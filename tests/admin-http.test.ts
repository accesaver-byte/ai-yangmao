import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { adminHttp } from '../scripts/admin-http';
vi.mock('node:child_process',()=>({spawnSync:vi.fn()}));
afterEach(()=>vi.resetAllMocks());
describe('administrator transport',()=>{
  it('passes credentials over stdin and preserves multiline JSON without shell evaluation',()=>{
    vi.mocked(spawnSync).mockReturnValue({status:0,stdout:'{"ok":true}\n200',stderr:'',pid:1,output:[]} as ReturnType<typeof spawnSync>);
    expect(adminHttp('https://local.test/api/admin/notify/claim','fixture-token',{reason:'line 1\n"line 2" $(`literal`)'})).toEqual({status:200,data:{ok:true}});
    const [command,args,options]=vi.mocked(spawnSync).mock.calls[0];
    expect(command).toBe('curl');
    expect(args).not.toContain('fixture-token');
    expect(options?.input).toContain('Authorization: Bearer fixture-token');
    expect(options?.input).toContain('request = "POST"');
    expect(args).not.toContain('--location');
  });
  it('retries a TLS handshake failure before the HTTP request was sent',()=>{
    vi.mocked(spawnSync).mockReturnValueOnce({status:35,stdout:'',stderr:'handshake',pid:1,output:[]} as ReturnType<typeof spawnSync>)
      .mockReturnValueOnce({status:0,stdout:'{"ok":true}\n200',stderr:'',pid:1,output:[]} as ReturnType<typeof spawnSync>);
    expect(adminHttp('https://local.test/api/admin/notify/claim','fixture-token',{}).data.ok).toBe(true);
    expect(vi.mocked(spawnSync)).toHaveBeenCalledTimes(2);
  });
  it('never retries a failed mutation or exposes credential-bearing diagnostics',()=>{
    vi.mocked(spawnSync).mockReturnValue({status:1,stdout:'',stderr:'fixture-token',pid:1,output:[]} as ReturnType<typeof spawnSync>);
    expect(()=>adminHttp('https://local.test/api/admin/notify/claim','fixture-token',{})).toThrow('未自动重试');
    expect(vi.mocked(spawnSync)).toHaveBeenCalledTimes(1);
  });
});
it('allows a minute for notice preview and claim only',()=>{
 vi.mocked(spawnSync).mockReturnValue({status:0,stdout:'{}\n200',pid:1,output:[],stderr:''} as ReturnType<typeof spawnSync>);
 for(const [path,seconds,timeout] of [['notify?kind=digest','60',60000],['notify','60',60000],['notify/claim','60',60000],['notify/id/ack','12',15000],['offers','12',15000]] as const){
  adminHttp('https://local.test/api/admin/'+path,'test',path==='notify/claim'?{}:undefined);
  const [,args,options]=vi.mocked(spawnSync).mock.calls.at(-1)!;
  expect(args![args!.indexOf('--max-time')+1]).toBe(seconds);expect(options?.timeout).toBe(timeout);
 }
});
