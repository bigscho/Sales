// Missive iframe compose payload for the Demo Coordinator Email action.
// Working Missive integrations nest recipients under `mailto.to_fields`;
// current JS API docs also list top-level `to_fields`. Both are set so the
// draft To line is filled. `deliver` stays false so Mia edits and sends.
// `from_field` is omitted: the JS compose API does not document it, and an
// unmatched closer alias would fail the draft. Missive keeps the default From.

export const MISSIVE_EMAIL_SUBJECT = "Our call";

export type MissiveAddressField = {
  address: string;
  name?: string;
};

export type MissiveEmailComposeOptions = {
  deliver: false;
  mailto: {
    to_fields: MissiveAddressField[];
    subject: string;
  };
  to_fields: MissiveAddressField[];
  subject: string;
};

export function prospectEmailAddress(email: string | null | undefined): string | null {
  const address = email?.trim() ?? "";
  return address.includes("@") ? address : null;
}

export function missiveEmailComposeOptions(opts: {
  email: string | null | undefined;
  name?: string | null;
  subject?: string;
}): MissiveEmailComposeOptions | null {
  const address = prospectEmailAddress(opts.email);
  if (!address) return null;
  const name = opts.name?.trim() || "";
  const toField: MissiveAddressField = name ? { address, name } : { address };
  const subject = opts.subject?.trim() || MISSIVE_EMAIL_SUBJECT;
  return {
    deliver: false,
    mailto: {
      to_fields: [toField],
      subject,
    },
    to_fields: [toField],
    subject,
  };
}

export function prospectMailtoUrl(email: string | null | undefined): string | null {
  const address = prospectEmailAddress(email);
  return address ? `mailto:${address}` : null;
}
