// On-demand Open Chat resolution: map a SendBlue group to a Missive
// conversation, discovering or creating the custom-channel thread when the
// mapping is missing. Dependency-injected so tests stay offline.

export interface OpenChatInput {
  groupId?: string | null;
  bookingId?: string | null;
  prospectPhone?: string | null;
  sourceKey?: string | null;
}

export interface OpenChatResult {
  found: boolean;
  conversationId?: string;
  created?: boolean;
  reason?:
    | "no_sendblue_group"
    | "internal_group"
    | "bridge_disabled"
    | "create_failed"
    | "unavailable";
  leadName?: string | null;
  subject?: string | null;
}

export interface OpenChatDeps {
  enabled(): boolean;
  findGroup(
    input: OpenChatInput
  ): Promise<{ groupId: string } | { reason: "no_sendblue_group" | "internal_group" } | null>;
  findMappedConversation(groupId: string): Promise<string | null>;
  knownHandles(groupId: string): Promise<Set<string>>;
  discover(groupId: string, handles: Set<string>): Promise<string | null>;
  leadMeta(groupId: string): Promise<{ leadName: string | null; subject: string | null }>;
  createConversation(opts: {
    groupId: string;
    leadName: string | null;
    subject: string | null;
  }): Promise<{ ok: boolean; conversationId: string | null }>;
  saveMapping(groupId: string, conversationId: string): Promise<void>;
  renameConversation?(conversationId: string, subject: string): Promise<void>;
}

/** Missing SendblueGroup rows may still open when a Missive mapping exists. */
export function resolveSidebarGroupLookup(input: {
  groupId: string;
  group: { groupId: string; internal: boolean } | null;
  mappedConversationId: string | null;
}): { groupId: string } | { reason: "no_sendblue_group" | "internal_group" } {
  if (input.group?.internal) return { reason: "internal_group" };
  if (input.group && !input.group.internal) return { groupId: input.group.groupId };
  if (input.mappedConversationId) return { groupId: input.groupId };
  return { reason: "no_sendblue_group" };
}

export async function resolveOpenChat(
  input: OpenChatInput,
  deps: OpenChatDeps
): Promise<OpenChatResult> {
  if (!deps.enabled()) return { found: false, reason: "bridge_disabled" };

  const group = await deps.findGroup(input);
  if (!group) return { found: false, reason: "no_sendblue_group" };
  if ("reason" in group) return { found: false, reason: group.reason };
  if (!group.groupId) return { found: false, reason: "no_sendblue_group" };

  const meta = await deps.leadMeta(group.groupId);
  const mapped = await deps.findMappedConversation(group.groupId);
  const renameLater = (conversationId: string) => {
    if (meta.subject && deps.renameConversation) {
      void Promise.resolve(deps.renameConversation(conversationId, meta.subject)).catch(() => {});
    }
  };
  if (mapped) {
    renameLater(mapped);
    return {
      found: true,
      conversationId: mapped,
      leadName: meta.leadName,
      subject: meta.subject,
    };
  }

  const handles = await deps.knownHandles(group.groupId);
  const discovered = await deps.discover(group.groupId, handles);
  if (discovered) {
    await deps.saveMapping(group.groupId, discovered);
    renameLater(discovered);
    return {
      found: true,
      conversationId: discovered,
      leadName: meta.leadName,
      subject: meta.subject,
    };
  }

  const created = await deps.createConversation({
    groupId: group.groupId,
    leadName: meta.leadName,
    subject: meta.subject,
  });
  if (!created.ok) return { found: false, reason: "create_failed" };

  let conversationId = created.conversationId;
  if (!conversationId) {
    conversationId = await deps.discover(group.groupId, handles);
  }
  if (!conversationId) return { found: false, reason: "create_failed" };

  await deps.saveMapping(group.groupId, conversationId);
  renameLater(conversationId);
  return {
    found: true,
    conversationId,
    created: true,
    leadName: meta.leadName,
    subject: meta.subject,
  };
}
