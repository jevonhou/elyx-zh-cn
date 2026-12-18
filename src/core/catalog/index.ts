import type {
  CatalogIndex,
  LocaleDocument,
  LocaleMessage,
  VersionProfile,
} from '../contracts/index.js';

export function extractPlaceholderSlots(text: string): readonly number[] {
  const slots: number[] = [];
  const re = /\{(\d+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    slots.push(Number(m[1]));
  }
  return slots;
}

export function buildCatalogIndex(
  locale: string,
  documents: readonly LocaleDocument[],
): CatalogIndex {
  const messages = new Map<string, LocaleMessage & { readonly domain: string }>();

  for (const doc of documents) {
    if (doc.schemaVersion !== 1) {
      throw new Error(`Unsupported locale schemaVersion in domain "${doc.domain}": ${String(doc.schemaVersion)}`);
    }
    if (doc.locale !== locale) {
      throw new Error(`Locale mismatch in domain "${doc.domain}": expected "${locale}", got "${doc.locale}"`);
    }
    for (const [id, msg] of Object.entries(doc.messages)) {
      if (messages.has(id)) {
        throw new Error(`Duplicate messageId "${id}" detected across locale domains`);
      }
      messages.set(id, { ...msg, domain: doc.domain });
    }
  }

  return { locale, messages };
}

export function validateProfileRulesAgainstCatalog(
  profile: VersionProfile,
  catalog: CatalogIndex,
): readonly string[] {
  const errors: string[] = [];
  const seenRuleKeys = new Set<string>();

  for (const rule of profile.rules) {
    const msg = catalog.messages.get(rule.messageId);
    if (!msg) {
      errors.push(`Profile rule references missing messageId "${rule.messageId}"`);
      continue;
    }
    const ruleKey = [
      rule.sourceDigest,
      rule.surface,
      rule.astRole,
      rule.logicalTarget ?? '*',
      rule.contextDigest ?? '*',
      String(rule.slotCount ?? 0),
    ].join('|');
    if (seenRuleKeys.has(ruleKey)) {
      errors.push(`Duplicate profile rule key for messageId "${rule.messageId}": ${ruleKey}`);
    }
    seenRuleKeys.add(ruleKey);

    const expectedSlots = rule.slotCount ?? 0;
    const msgSlots = msg.slots ?? [];
    if (expectedSlots !== msgSlots.length) {
      errors.push(
        `Slot count mismatch for "${rule.messageId}": rule expects ${expectedSlots}, locale declares ${msgSlots.length}`,
      );
      continue;
    }
    const expectedOrder = Array.from({ length: expectedSlots }, (_, idx) => idx);
    for (let i = 0; i < expectedSlots; i++) {
      if (msgSlots[i] !== i) {
        errors.push(`Locale slots for "${rule.messageId}" must preserve exact order [0..${expectedSlots - 1}]`);
        break;
      }
    }
    const actualSlots = extractPlaceholderSlots(msg.text);
    if (
      actualSlots.length !== expectedOrder.length ||
      actualSlots.some((slot, idx) => slot !== expectedOrder[idx])
    ) {
      errors.push(
        `Locale text placeholders for "${rule.messageId}" must match exact sequence [${expectedOrder.join(',')}], got [${actualSlots.join(',')}]`,
      );
    }
  }

  return errors;
}
