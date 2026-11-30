/**
 * WhatsApp shows a member whose number is hidden from a non-contact as a masked phone label, e.g.
 * "+351∙∙∙∙∙∙∙37" (U+2219). It is not a name: storing it would overwrite the person's real name, as
 * happened on 11-30 when a new bot account first saw community members. Any run of three or more
 * mask characters between digits counts, as does any U+2219 at all.
 */
const MASK_CHARACTERS = '∙•·*';

export function isMaskedPhoneLabel(value: string | null | undefined): boolean {
  const label = value?.trim();
  if (!label) return false;
  if (label.includes('∙')) return true;
  return new RegExp(`^\\+?[\\d\\s()-]*[${MASK_CHARACTERS}]{3,}[\\d\\s()-]*$`, 'u').test(label);
}
