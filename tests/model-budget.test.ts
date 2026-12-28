import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/worker/index';
import { identityDb } from './fixtures/identity/db';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('model attempts consume their own budget records', () => {
  it('records usage from an invalid first response before using a fallback', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'fake');
    vi.stubEnv('OPENROUTER_API_KEY', 'fake');
    vi.stubEnv('OPENROUTER_MODEL', 'fake:free');
    vi.stubEnv('DEEPSEEK_API_KEY', '');
    vi.stubEnv('LLM_MIN_GAP_MS', '0');
    const reservations: string[] = [], settlements: number[] = [];
    const budget = {
      async reserve(provider: string) { reservations.push(provider); return { id: reservations.length, tokens: 100000, costCny: 0 }; },
      async settle(_reservation: unknown, _provider: string, tokens: number) { settlements.push(tokens); },
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      expect(JSON.parse(String(init.body))).not.toHaveProperty('thinking');
      if (url.includes('generativelanguage')) return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'not-json' }] } }], usageMetadata: { totalTokenCount: 50000 } }));
      if (url.includes('openrouter.ai')) return new Response(JSON.stringify({ choices: [{ message: { content: '{"offers":[]}' } }], usage: { total_tokens: 10 } }));
      throw new Error('unexpected provider');
    }));
    const { extract } = await import('../pipeline/llm');
    const result = await extract('Vendor', 'https://vendor.example/free', 'Free tokens', () => undefined, { budget });
    expect(result.provider).toBe('openrouter');
    expect(reservations).toEqual(['gemini', 'openrouter']);
    expect(settlements).toEqual([50000, 10]);
  });

  it('keeps a conservative reservation when a paid provider omits usage metadata', async () => {
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fake');
    vi.stubEnv('LLM_MIN_GAP_MS', '0');
    const settle = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"offers":[]}' } }] }))));
    const { extract } = await import('../pipeline/llm');
    const result = await extract('Vendor', 'https://vendor.example/free', 'Free tokens', () => undefined, {
      allowPaid: true,
      budget: { async reserve() { return { id: 1, tokens: 10000, costCny: 0.1 }; }, settle },
    });
    expect(result.tokens).toBe(10000);
    expect(result.costCny).toBe(0.1);
    expect(settle).not.toHaveBeenCalled();
  });

  it('keeps screening spend off the extraction cap and enforces free pools', async () => {
    const f = identityDb();
    const seedModelRuns = (spec: { line?: string; costCny?: number; pool?: string; purpose?: string; count?: number }) => {
      for (let i = 0; i < (spec.count ?? 1); i++) f.sqlite.prepare(`INSERT INTO runs(kind, started_at, ok, stats, tokens, cost_cny) VALUES ('model', ?, 0, ?, 10, ?)`).run(new Date().toISOString(), JSON.stringify({ line: spec.line ?? null, pool: spec.pool ?? null, purpose: spec.purpose ?? null }), spec.costCny ?? 0);
    };
    const reserve = (body: Record<string, unknown>) => worker.fetch(new Request('https://local.test/api/ingest/model-budget/reserve', { method: 'POST', headers: { Authorization: 'Bearer ingest-test-token-123', 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'openrouter', tokens: 10, ...body }) }), { DB: f.db, INGEST_TOKEN: 'ingest-test-token-123', ADMIN_TOKEN: 'admin-test-token-123456', MONTHLY_COST_CAP_CNY: '10' } as never, {} as ExecutionContext);
    const free = { costCny: 0, line: 'screening', pool: 'openrouter-free' };
    seedModelRuns({ line: 'extraction', costCny: 10 });
    expect((await reserve({ provider: 'openrouter', tokens: 10, costCny: 0.1, line: 'screening' })).status).toBe(200);
    seedModelRuns({ pool: 'openrouter-free', purpose: 'backfill', count: 400 });
    expect((await reserve({ provider: 'openrouter', tokens: 10, costCny: 0, line: 'screening', pool: 'openrouter-free', purpose: 'backfill' })).status).toBe(429);
    seedModelRuns({ pool: 'openrouter-free', purpose: 'normal', count: 400 });
    expect((await reserve({ ...free, purpose: 'normal' })).status).toBe(429);
    expect((await reserve({ ...free, purpose: 'urgent' })).status).toBe(200);
  });
});

it.each([
  ['2026-12-25T01:00Z', 2, true],
  ['2026-12-25T04:00Z', 1, true],
  ['2026-12-26T06:00Z', 1, true],
  ['2026-12-28T06:00Z', 2, false],
] as const)('bills DeepSeek at request time %s and reserves peak misses', async (time, multiplier, cache) => {
  vi.stubEnv('DEEPSEEK_API_KEY','fake');
  vi.stubEnv('LLM_MIN_GAP_MS','0');
  const now=vi.spyOn(Date,'now').mockReturnValue(Date.parse(time));
  const bodies:any[]=[];
  vi.stubGlobal('fetch',async (url:string,init:RequestInit)=>{
    bodies.push(JSON.parse(String(init.body)));
    if(url.includes('model-budget'))return Response.json({id:1});
    now.mockReturnValue(Date.parse(time)+4*3600000);
    return Response.json({choices:[{message:{content:'{}'}}],usage:{total_tokens:1100,prompt_tokens:1000,completion_tokens:100,...(cache?{prompt_cache_hit_tokens:800,prompt_cache_miss_tokens:200}:{})}});
  });
  try {
    const {completeTierPrompt}=await import('../pipeline/llm');
    const result=await completeTierPrompt('s','u',Date.now()+60000,'paid');
    expect(bodies[1].thinking).toEqual({type:'disabled'});
    expect(bodies[0].costCny).toBeCloseTo(2*(1026+8192*4)/1e6,9);
    expect(result.costCny).toBeCloseTo(multiplier*((cache?216:1000)+400)/1e6,9);
    expect(bodies[2].costCny).toBe(result.costCny);
  }finally{now.mockRestore();}
});

it('enforces default monthly and daily caps while allowing free calls above the monthly cap',async()=>{
 const f=identityDb();
 const reserve=async(line:string,costCny:number,dailyCny?:number)=>(await worker.fetch(new Request('https://local.test/api/ingest/model-budget/reserve',{method:'POST',headers:{Authorization:'Bearer ingest-test-token-123','Content-Type':'application/json'},body:JSON.stringify({provider:'test',tokens:10,line,costCny,dailyCny})}),{DB:f.db,INGEST_TOKEN:'ingest-test-token-123',ADMIN_TOKEN:'admin-test-token-123456'} as never,{} as ExecutionContext)).status;
 expect(await reserve('extraction',72)).toBe(200);
 expect(await reserve('extraction',0.01)).toBe(429);
 expect(await reserve('screening',0.21)).toBe(429);
 expect(await reserve('screening',72,100)).toBe(200);
 expect(await reserve('screening',0.01,100)).toBe(429);
 f.sqlite.prepare("INSERT INTO runs(kind,started_at,ok,stats,tokens,cost_cny) VALUES ('model',?,0,'{}',10,73)").run(new Date().toISOString());
 expect(await reserve('extraction',0)).toBe(200);
});

it.each(['cost_exhausted','pool_exhausted',undefined])('only disables paid tier reservations for structured cost exhaustion (%s)',async quota=>{
 vi.stubEnv('DEEPSEEK_API_KEY','test');
 vi.stubEnv('GEMINI_API_KEY','');
 vi.stubEnv('OPENROUTER_API_KEY','');
 vi.stubEnv('USE_GLM','0');
 const fetcher=vi.fn(async()=>Response.json({error:'cost_exhausted',quota},{status:429}));
 vi.stubGlobal('fetch',fetcher);
 const {completeTierPrompt,modelAvailable,DeferError}=await import('../pipeline/llm');
 const {BudgetExhaustedError}=await import('../pipeline/budget');
 const blocked=quota==='cost_exhausted';
 for(let i=0;i<2;i++)await expect(completeTierPrompt('s','u',Date.now()+60000,'paid')).rejects.toBeInstanceOf(blocked?DeferError:BudgetExhaustedError);
 expect(modelAvailable(true)).toBe(!blocked);
 expect(fetcher).toHaveBeenCalledTimes(blocked?1:2);
});
