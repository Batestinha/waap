import { describe, expect, it } from 'vitest';
import { isMaskedPhoneLabel } from '../src/platform/identity/maskedPhoneLabel';

describe('masked phone labels', () => {
  it('recognizes WhatsApp number masks and leaves real names alone', () => {
    for (const masked of ['+351∙∙∙∙∙∙∙37', '+351 ∙∙∙ ∙∙∙ 101', '∙∙∙', '+351*******01', '91•••••12']) expect(isMaskedPhoneLabel(masked)).toBe(true);
    for (const name of ['Ana Sousa', 'João (Escalada)', 'Bloco · Kalash', '+351 912 345 678', 'Zé', '', undefined]) expect(isMaskedPhoneLabel(name)).toBe(false);
  });
});
