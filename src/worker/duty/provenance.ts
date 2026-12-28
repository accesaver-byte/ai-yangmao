import { admissionPage, dutyOfficialTier, type DutyEntry, type VendorEvidence } from '../../shared/duty';
import type { SourceFetch } from '../../shared/identity/fetch-evidence';
import { verifyFetchProvenance } from '../identity/fetch-provenance';

/** Only the retained text is evidence. Duty authorizes both ends of a redirect independently. */
export async function verifyDutyPage(
  proof: SourceFetch,
  original: string,
  text: string,
  vendor: VendorEvidence | null,
  entry?: DutyEntry,
  admission = false,
) {
  // The collector returns early on truncated embeds. Run its author, endpoint and status-ID
  // checks against the retained text even in that case, without modifying the capture.
  const embed = proof.method === 'first_party_embed';
  const checked = await verifyFetchProvenance(embed ? { ...proof, truncated: false } : proof, original, proof.finalUrl, text);
  const valid = checked.valid;
  const physical = proof.method === 'direct' || proof.method === 'readability';
  if (
    !valid ||
    !text.trim() ||
    !proof.sourceVerified ||
    (embed && !checked.direct) ||
    (physical && new URL(proof.fetchedUrl).href !== new URL(proof.finalUrl).href)
  ) {
    return { valid, official: false, tier: null };
  }
  if (admission) return { valid, official: admissionPage(original, proof.finalUrl), tier: null };
  const tier = vendor && dutyOfficialTier(original, vendor, entry);
  // The persisted evidence address is the original page, so preserve its tier.
  const official = !!(tier && vendor && dutyOfficialTier(proof.finalUrl, vendor, entry));
  return { valid, official, tier: official ? tier : null };
}
