import assert from "node:assert/strict";
import test from "node:test";
import {
  applyEmailFilterMutations,
  decideEmailFilter,
  emailFilterEnabled,
  isAutomatedNoise,
  isNonDemoBookedProspect,
  isSendBlueOrCustomChannel,
  fullNameAppearsInText,
  hitsCloserInbox,
  looksLikeHiringOrOps,
  looksLikeColdFreelancePitch,
  buildAiTriagePrompt,
  matchBookedProspect,
  namesMatch,
  parseAiTriageResponse,
  emailFilterPayloadDiagnostics,
  parseIncomingEmailPayload,
  type BookedProspect,
  type EmailFilterLookups,
  type IncomingEmail,
} from "./email-filter";

function scheduled(p: BookedProspect) {
  return { ...p, key: p.name, demoDate: new Date(Date.now() + 3600000), status: "pending", openRequest: false };
}

const prospects: BookedProspect[] = [
  { name: "Jane Doe", email: "jane@example.com", phone: "4258706396" },
  { name: "John Smith", email: "john@brokerage.com", phone: "3135550199" },
];

function lookups(over: Partial<EmailFilterLookups> = {}): EmailFilterLookups {
  return {
    findClientByEmail: async () => null,
    findClientByName: async () => null,
    findBookedProspects: async () => prospects.map(scheduled),
    ...over,
  };
}

function mail(over: Partial<IncomingEmail> = {}): IncomingEmail {
  return {
    conversationId: "conv-1",
    messageId: "msg-1",
    fromEmail: "jane@example.com",
    fromName: "Jane Doe",
    toEmails: ["colin@grsfd.co"],
    ccEmails: [],
    subject: "Tomorrow's call",
    preview: "Can we still meet?",
    body: "",
    headers: {},
    ...over,
  };
}

test("filter stays dry-run unless MISSIVE_EMAIL_FILTER_ENABLED is exactly true", () => {
  assert.equal(emailFilterEnabled({}), false);
  assert.equal(emailFilterEnabled({ MISSIVE_EMAIL_FILTER_ENABLED: "yes" }), false);
  assert.equal(emailFilterEnabled({ MISSIVE_EMAIL_FILTER_ENABLED: "true" }), true);
});

test("booked prospect matches on email, display name, or phone in the body", () => {
  assert.equal(matchBookedProspect(mail(), prospects)?.name, "Jane Doe");
  assert.equal(
    matchBookedProspect(mail({ fromEmail: "other@mail.com", fromName: "John Smith" }), prospects)
      ?.name,
    "John Smith"
  );
  assert.equal(
    matchBookedProspect(
      mail({
        fromEmail: "alt@mail.com",
        fromName: "J Smith",
        body: "Call me at (313) 555-0199",
      }),
      prospects
    )?.name,
    "John Smith"
  );
});

test("existing client on admin@ is hard-excluded even if the name looks familiar", async () => {
  const d = await decideEmailFilter(
    mail({
      fromEmail: "client@realty.com",
      fromName: "Pat Client",
      toEmails: ["admin@grassfed.tech"],
      subject: "Campaign is live — billing question",
    }),
    lookups({
      findClientByEmail: async (email) =>
        email === "client@realty.com"
          ? { email, name: "Pat Client", reason: "existing_client_deal_closed_won" }
          : null,
    })
  );
  assert.equal(d.action, "exclude_client");
});

test("booked prospect email routes to Mia", async () => {
  const d = await decideEmailFilter(mail(), lookups());
  assert.equal(d.action, "route_to_mia");
  assert.equal(d.reason, "demo_reply");
});

test("recruiting, billing, newsletters, and internal team mail are skipped", async () => {
  assert.equal(
    isAutomatedNoise(mail({ fromEmail: "jobs@indeed.com", fromName: "Indeed" })),
    true
  );
  const stripe = await decideEmailFilter(
    mail({ fromEmail: "invoice@stripe.com", fromName: "Stripe", subject: "Your receipt" }),
    lookups()
  );
  assert.equal(stripe.action, "skip_noise");
  const news = await decideEmailFilter(
    mail({
      fromEmail: "news@example.com",
      fromName: "Weekly News",
      headers: { "List-Unsubscribe": "<mailto:unsub@example.com>" },
    }),
    lookups()
  );
  assert.equal(news.action, "skip_noise");
  const internal = await decideEmailFilter(
    mail({ fromEmail: "matthew@grsfd.co", fromName: "Matthew", toEmails: ["colin@grsfd.co"] }),
    lookups()
  );
  assert.equal(internal.action, "skip_noise");
});

test("AI triage handles ambiguous mail only after linking the demo", async () => {
  const unknown = mail({
    fromEmail: "agent.personal@gmail.com",
    fromName: "Alex Agent",
    subject: "Question about the Grassfed demo",
    preview: "Can we move the call?",
  });
  const unmatched = await decideEmailFilter(unknown, lookups(), { classifyUnknown: async () => true });
  assert.equal(unmatched.reason, "no_unique_demo");
  const ambiguous = mail({ subject: "Question", preview: "Do you need anything from me?" });
  const yes = await decideEmailFilter(ambiguous, lookups(), {
    classifyUnknown: async () => true,
  });
  assert.equal(yes.action, "route_to_mia");
  assert.equal(yes.usedAi, true);

  const no = await decideEmailFilter(ambiguous, lookups(), {
    classifyUnknown: async () => false,
  });
  assert.equal(no.action, "skip");

  const boom = await decideEmailFilter(ambiguous, lookups(), {
    classifyUnknown: async () => {
      throw new Error("timeout");
    },
  });
  assert.equal(boom.action, "skip");
  assert.equal(boom.reason, "ai_failed");
});

test("client lookup failure fail-safes to exclude, never routes to Mia", async () => {
  const d = await decideEmailFilter(
    mail(),
    lookups({
      findClientByEmail: async () => {
        throw new Error("db down");
      },
    })
  );
  assert.equal(d.action, "exclude_client");
  assert.equal(d.reason, "client_lookup_failed");
});

test("payload parser reads Missive incoming-email webhook shape", () => {
  const parsed = parseIncomingEmailPayload({
    conversation: { id: "c1" },
    latest_message: {
      id: "m1",
      subject: "Hello",
      preview: "Hi",
      from_field: { name: "Jane Doe", address: "Jane@Example.com" },
      to_fields: [{ address: "admin@grassfed.tech" }],
    },
  });
  assert.equal(parsed?.fromEmail, "jane@example.com");
  assert.equal(parsed?.conversationId, "c1");
  assert.deepEqual(parsed?.toEmails, ["admin@grassfed.tech"]);
});

test("payload parser accepts root.message (custom-channel / alternate Missive shape)", () => {
  const parsed = parseIncomingEmailPayload({
    rule: { type: "incoming_email" },
    conversation: { id: "c-msg" },
    message: {
      id: "m-msg",
      subject: "Declined: Rich Gailey",
      preview: "Rich Gailey declined",
      from_field: { name: "Google Calendar", address: "calendar-notification@google.com" },
      to_fields: [{ address: "colin@grsfd.co" }],
      cc_fields: [{ address: "matthew@grsfd.co" }],
    },
  });
  assert.equal(parsed?.conversationId, "c-msg");
  assert.equal(parsed?.messageId, "m-msg");
  assert.equal(parsed?.fromEmail, "calendar-notification@google.com");
  assert.deepEqual(parsed?.toEmails, ["colin@grsfd.co"]);
  assert.deepEqual(parsed?.ccEmails, ["matthew@grsfd.co"]);
  assert.equal(parsed?.ruleType, "incoming_email");
});

test("payload parser accepts conversation.latest_message", () => {
  const parsed = parseIncomingEmailPayload({
    conversation: {
      id: "c-nested",
      subject: "Thread",
      latest_message: {
        id: "m-nested",
        subject: "Canceled: Demo",
        from_field: { name: "Debra Carpluk", address: "debra@example.com" },
        to_fields: [{ address: "admin@grassfed.tech" }],
      },
    },
  });
  assert.equal(parsed?.conversationId, "c-nested");
  assert.equal(parsed?.messageId, "m-nested");
  assert.equal(parsed?.fromEmail, "debra@example.com");
  assert.equal(parsed?.subject, "Canceled: Demo");
});

test("payload parser accepts conversation-only fallback payloads", () => {
  const parsed = parseIncomingEmailPayload({
    rule: { type: "incoming_email" },
    conversation: {
      id: "c-only",
      subject: "Demo tomorrow",
      latest_message_subject: "Re: Demo tomorrow",
      authors: [{ name: "Jane Doe", address: "Jane@Example.com" }],
    },
  });
  assert.equal(parsed?.conversationId, "c-only");
  assert.equal(parsed?.messageId, null);
  assert.equal(parsed?.fromEmail, null);
  assert.equal(parsed?.fromName, null);
  assert.equal(parsed?.subject, "Re: Demo tomorrow");
  assert.equal(parsed?.conversationSubject, "Demo tomorrow");
  assert.equal(parsed?.ruleType, "incoming_email");
});

test("payload parser accepts a bare latest_message id string", () => {
  const parsed = parseIncomingEmailPayload({
    conversation: { id: "c-id" },
    latest_message: "m-bare",
  });
  assert.equal(parsed?.conversationId, "c-id");
  assert.equal(parsed?.messageId, "m-bare");
});

test("unrecognized payloads return null and diagnostics stay non-PII", () => {
  assert.equal(parseIncomingEmailPayload({ foo: 1, bar: true }), null);
  assert.equal(parseIncomingEmailPayload({ conversation: { subject: "Hello" } }), null);
  assert.equal(parseIncomingEmailPayload(["latest_message"]), null);
  const diag = emailFilterPayloadDiagnostics({
    rule: { type: "incoming_email", description: "secret-looking" },
    conversation: { id: "c1", subject: "Do not log this subject" },
    extra: true,
  });
  assert.deepEqual(diag.topLevelKeys, ["conversation", "extra", "rule"]);
  assert.equal(diag.ruleType, "incoming_email");
  assert.equal(diag.hasConversationId, true);
  assert.equal(diag.hasLatestMessage, false);
  assert.equal(diag.hasMessage, false);
  assert.equal(diag.hasConversationLatestMessage, false);
  assert.equal(JSON.stringify(diag).includes("Do not log this subject"), false);
  assert.equal(JSON.stringify(diag).includes("secret-looking"), false);
});

test("AI JSON parser accepts route_to_mia booleans", () => {
  assert.equal(parseAiTriageResponse('{"route_to_mia": true}'), true);
  assert.equal(parseAiTriageResponse('noise {"route_to_mia": false}'), false);
  assert.equal(parseAiTriageResponse("not json"), null);
});

test("SDR interview calendar rows never enter booked-prospect matching", () => {
  assert.equal(
    isNonDemoBookedProspect({
      name: "Grassfed SDR Training — Day 1 Kickoff & Tech Onboarding",
      email: "trainee@example.com",
      phone: null,
    }),
    true
  );
  assert.equal(
    isNonDemoBookedProspect({
      name: "Alim Muhammad",
      email: "alim@example.com",
      phone: null,
      title: "SDR interview — Alim Muhammad",
    }),
    true
  );
  assert.equal(
    matchBookedProspect(
      mail({ fromEmail: "alim@example.com", fromName: "Alim Muhammad", subject: "CONTRACT NEGOTIATION" }),
      [
        {
          name: "Alim Muhammad",
          email: "alim@example.com",
          phone: null,
          title: "SDR interview — Alim Muhammad",
        },
      ]
    ),
    null
  );
});

test("exact booked-prospect email wins over hiring text in the body, not an SDR subject", async () => {
  const alimProspects: BookedProspect[] = [
    { name: "Alim Muhammad", email: "alim@example.com", phone: "3135550100" },
    { name: "Robin Orscheln", email: "robin@example.com", phone: null },
  ];
  const alimLookups = lookups({ findBookedProspects: async () => alimProspects.map(scheduled) });

  const signature = await decideEmailFilter(
    mail({
      fromEmail: "alim@example.com",
      fromName: "Alim Muhammad",
      subject: "Tomorrow's call",
      preview: "Still on?",
      body: "Still on?\n--\nWe're hiring! Also please DocuSign the contractor agreement.",
    }),
    alimLookups
  );
  assert.equal(signature.action, "route_to_mia");
  assert.equal(signature.reason, "demo_reply");

  const contract = await decideEmailFilter(
    mail({
      fromEmail: "alim@example.com",
      fromName: "Alim Muhammad",
      subject: "CONTRACT NEGOTIATION",
      preview: "Please review the contractor agreement.",
    }),
    alimLookups
  );
  assert.equal(contract.action, "skip_noise");
  assert.equal(contract.reason, "hiring_or_ops");

  const bank = await decideEmailFilter(
    mail({
      fromEmail: "alim@example.com",
      fromName: "Alim Muhammad",
      subject: "Re: Bank Details Adjustment",
      preview: "Updated payout account.",
    }),
    alimLookups
  );
  assert.equal(bank.action, "skip_noise");
  assert.equal(bank.reason, "hiring_or_ops");

  const application = await decideEmailFilter(
    mail({
      fromEmail: "jobs@example.com",
      fromName: "Hiring Bot",
      subject: "New application: Sales Development Representative",
    }),
    alimLookups
  );
  assert.equal(application.action, "skip_noise");

  const farm = await decideEmailFilter(
    mail({
      fromEmail: "reports@example.com",
      fromName: "Ops",
      subject: "Farm MLS-active scrub",
    }),
    alimLookups
  );
  assert.equal(farm.action, "skip_noise");

  const paused = await decideEmailFilter(
    mail({
      fromEmail: "reports@example.com",
      fromName: "Ops",
      subject: "Paused campaigns — daily",
    }),
    alimLookups
  );
  assert.equal(paused.action, "skip_noise");
});

test("paying client hold-up mail on admin@ stays a client exclusion", async () => {
  const d = await decideEmailFilter(
    mail({
      fromEmail: "client@realty.com",
      fromName: "Pat Client",
      toEmails: ["admin@grassfed.tech"],
      subject: "Re: What's the hold up?",
    }),
    lookups({
      findClientByEmail: async (email) =>
        email === "client@realty.com"
          ? { email, name: "Pat Client", reason: "existing_client_deal_closed_won" }
          : null,
    })
  );
  assert.equal(d.action, "exclude_client");
});

test("Declined demo prospect mail still routes to Mia", async () => {
  const d = await decideEmailFilter(
    mail({
      fromEmail: "calendar-notification@google.com",
      fromName: "Google Calendar",
      subject: "Declined: Robin Orscheln and Colin Schofield",
      preview: "Robin Orscheln declined this invitation.",
    }),
    lookups({
      findBookedProspects: async () => [
        { name: "Robin Orscheln", email: "robin@example.com", phone: null },
      ].map(scheduled),
    })
  );
  assert.equal(d.action, "route_to_mia");
  assert.equal(d.matchedProspect, "Robin Orscheln");
});

test("looksLikeHiringOrOps catches contractor and digest subjects", () => {
  assert.equal(looksLikeHiringOrOps(mail({ subject: "CONTRACT NEGOTIATION" })), true);
  assert.equal(looksLikeHiringOrOps(mail({ subject: "Re: Bank Details Adjustment" })), true);
  assert.equal(
    looksLikeHiringOrOps(mail({ subject: "Declined: Robin Orscheln and Colin Schofield" })),
    false
  );
});

test("live mode labels matched demo mail and never closes rejected email", async () => {
  const calls: string[] = [];
  const mutations = {
    label: async (id: string, labelIds: string[]) => {
      calls.push(`label:${id}:${labelIds.join(",")}`);
      return true;
    },
  };

  const rejectedEmail = mail({
    conversationId: "conv-reject",
    fromEmail: "invoice@stripe.com",
    fromName: "Stripe",
    subject: "Your receipt",
    messageType: "email",
  });
  const rejected = await decideEmailFilter(rejectedEmail, lookups());
  const leftOpen = await applyEmailFilterMutations({
    live: true,
    decision: rejected,
    email: rejectedEmail,
    labelId: "label-mia-demo",
    mutations,
  });
  assert.equal(leftOpen.labeled, false);
  assert.equal(leftOpen.disposition, "leave_open");
  assert.deepEqual(calls, []);

  const routed = await applyEmailFilterMutations({
    live: true,
    decision: { action: "route_to_mia", reason: "booked_prospect_match" },
    email: mail({ conversationId: "conv-demo", messageType: "email" }),
    labelId: "label-mia-demo",
    mutations,
  });
  assert.equal(routed.labeled, true);
  assert.equal(routed.disposition, "route_to_mia");
  assert.deepEqual(calls, ["label:conv-demo:label-mia-demo"]);
});

test("live rejected non-demo emails never trigger a Missive close or archive mutation", async () => {
  const missiveCalls: Array<{ method: string; body: string }> = [];
  const mutations = {
    label: async (id: string, labelIds: string[]) => {
      missiveCalls.push({
        method: "PATCH",
        body: JSON.stringify({
          conversations: [{ id, add_shared_labels: labelIds }],
        }),
      });
      return true;
    },
  };

  const cases: IncomingEmail[] = [
    mail({
      conversationId: "conv-client",
      fromEmail: "client@realty.com",
      fromName: "Pat Client",
      subject: "Campaign is live — billing question",
      messageType: "email",
    }),
    mail({
      conversationId: "conv-noise",
      fromEmail: "invoice@stripe.com",
      fromName: "Stripe",
      subject: "Your receipt",
      messageType: "email",
    }),
    mail({
      conversationId: "conv-ai",
      fromEmail: "vendor@example.com",
      fromName: "Vendor",
      subject: "Checking in",
      preview: "Following up on last week.",
      messageType: "email",
    }),
  ];

  const clientLookups = lookups({
    findClientByEmail: async (email) =>
      email === "client@realty.com"
        ? { email, name: "Pat Client", reason: "existing_client_deal_closed_won" }
        : null,
  });

  for (const email of cases) {
    const decision = await decideEmailFilter(email, clientLookups, {
      classifyUnknown: async () => false,
    });
    assert.notEqual(decision.action, "route_to_mia");
    const result = await applyEmailFilterMutations({
      live: true,
      decision,
      email,
      labelId: "label-mia-demo",
      mutations,
    });
    assert.equal(result.labeled, false);
    assert.equal(result.disposition, "leave_open");
  }

  assert.deepEqual(missiveCalls, []);
});

test("SDR hiring, contract, and bank-details emails are rejected and not labeled", async () => {
  const alimProspects: BookedProspect[] = [
    { name: "Alim Muhammad", email: "alim@example.com", phone: "3135550100" },
  ];
  const alimLookups = lookups({ findBookedProspects: async () => alimProspects.map(scheduled) });
  const calls: string[] = [];
  const mutations = {
    label: async (id: string, labelIds: string[]) => {
      calls.push(`label:${id}:${labelIds.join(",")}`);
      return true;
    },
  };

  const samples: IncomingEmail[] = [
    mail({
      conversationId: "conv-hire",
      fromEmail: "jobs@example.com",
      fromName: "Hiring Bot",
      subject: "New application: Sales Development Representative",
      messageType: "email",
    }),
    mail({
      conversationId: "conv-docusign",
      fromEmail: "docusign@example.com",
      fromName: "DocuSign",
      subject: "Please sign Exhibit B",
      messageType: "email",
    }),
  ];

  for (const email of samples) {
    const decision = await decideEmailFilter(email, alimLookups);
    assert.equal(decision.action, "skip_noise");
    assert.equal(decision.reason, "hiring_or_ops");
    const result = await applyEmailFilterMutations({
      live: true,
      decision,
      email,
      labelId: "label-mia-demo",
      mutations,
    });
    assert.equal(result.labeled, false);
    assert.equal(result.disposition, "leave_open");
  }

  assert.deepEqual(calls, []);
});

test("dry-run mode performs zero label mutations", async () => {
  const calls: string[] = [];
  const mutations = {
    label: async () => {
      calls.push("label");
      return true;
    },
  };
  const logs: Array<Record<string, unknown> | undefined> = [];
  const rejected = await applyEmailFilterMutations({
    live: false,
    decision: { action: "skip_noise", reason: "hiring_or_ops" },
    email: mail({ conversationId: "conv-1", messageType: "email" }),
    labelId: "label-mia-demo",
    mutations,
    log: (_msg, extra) => {
      logs.push(extra);
    },
  });
  const routed = await applyEmailFilterMutations({
    live: false,
    decision: { action: "route_to_mia", reason: "booked_prospect_match" },
    email: mail({ conversationId: "conv-2", messageType: "email" }),
    labelId: "label-mia-demo",
    mutations,
    log: (_msg, extra) => {
      logs.push(extra);
    },
  });
  assert.deepEqual(calls, []);
  assert.equal(rejected.disposition, "would_leave_open");
  assert.equal(routed.disposition, "would_route");
  assert.equal(routed.labeled, false);
  assert.equal(logs[0]?.disposition, "would_leave_open");
  assert.equal(logs[1]?.disposition, "would_route");
});

test("SendBlue / custom-channel conversations are skipped and never labeled", async () => {
  const sendblue = mail({
    conversationId: "conv-sb",
    fromEmail: null,
    fromName: "Daysi Quiles",
    subject: "Grassfed SendBlue",
    messageType: "custom_text",
    accountId: "chan-1",
    accountType: "custom",
    references: ["sb-group:grp1"],
    externalId: "sb-msg:handle-1",
  });
  assert.equal(isSendBlueOrCustomChannel(sendblue, { MISSIVE_CUSTOM_CHANNEL_ID: "chan-1" }), true);

  const decision = await decideEmailFilter(sendblue, lookups(), {
    env: { MISSIVE_CUSTOM_CHANNEL_ID: "chan-1" },
  });
  assert.equal(decision.action, "skip");
  assert.equal(decision.reason, "sendblue_or_custom_channel");

  const calls: string[] = [];
  const result = await applyEmailFilterMutations({
    live: true,
    decision: { action: "route_to_mia", reason: "booked_prospect_match" },
    email: sendblue,
    env: { MISSIVE_CUSTOM_CHANNEL_ID: "chan-1" },
    labelId: "label-mia-demo",
    mutations: {
      label: async () => {
        calls.push("label");
        return true;
      },
    },
  });
  assert.equal(result.labeled, false);
  assert.equal(result.disposition, "leave_open");
  assert.deepEqual(calls, []);
});

test("fail-open on AI/DB error never labels or mutates an unknown human email", async () => {
  const unknown = mail({
    fromEmail: "agent.personal@gmail.com",
    fromName: "Alex Agent",
    subject: "Question about the Grassfed demo",
    preview: "Can we move the call?",
    messageType: "email",
  });
  const dbFail = await decideEmailFilter(
    unknown,
    lookups({
      findClientByEmail: async () => {
        throw new Error("db down");
      },
    })
  );
  assert.equal(dbFail.reason, "client_lookup_failed");

  const aiFail = await decideEmailFilter(unknown, lookups(), {
    classifyUnknown: async () => {
      throw new Error("timeout");
    },
  });
  assert.equal(aiFail.reason, "no_unique_demo");

  const calls: string[] = [];
  for (const decision of [dbFail, aiFail]) {
    const result = await applyEmailFilterMutations({
      live: true,
      decision,
      email: unknown,
      labelId: "label-mia-demo",
      mutations: {
        label: async () => {
          calls.push("label");
          return true;
        },
      },
    });
    assert.equal(result.labeled, false);
    assert.equal(result.disposition, "leave_open");
  }
  assert.deepEqual(calls, []);
});

test("body name matching requires an adjacent full name and skips collisions", () => {
  assert.equal(fullNameAppearsInText("Tom Tom", "Please call Tom Tom tomorrow"), false);
  assert.equal(fullNameAppearsInText("Chris Day", "Christmas party on Monday"), false);
  assert.equal(fullNameAppearsInText("Chris Day", "Chris Day sent the listing"), true);
  assert.equal(fullNameAppearsInText("Kim Geary", "Geary, Kim confirmed"), true);
  assert.equal(namesMatch("Geary, Kim", "Kim Geary"), true);
  assert.equal(namesMatch("Zhou, Lina", "Lina Zhou"), true);
});

test("automated senders and internal grsfd.ai mail never reach prospect matching", async () => {
  const booked = lookups({
    findBookedProspects: async () => [
      { name: "Robin Orscheln", email: "robin@example.com", phone: "3135550199" },
    ].map(scheduled),
  });
  const fireflies = await decideEmailFilter(
    mail({
      fromEmail: "transcripts@fireflies.ai",
      fromName: "Fireflies",
      subject: "Meeting recap",
      body: "Robin Orscheln talked about the demo.",
    }),
    booked
  );
  assert.equal(fireflies.action, "skip_noise");
  assert.equal(fireflies.reason, "automated_noise");

  const trellus = await decideEmailFilter(
    mail({ fromEmail: "alerts@trellus.ai", fromName: "Trellus", subject: "Call summary" }),
    booked
  );
  assert.equal(trellus.reason, "automated_noise");

  const internal = await decideEmailFilter(
    mail({ fromEmail: "colin@grsfd.ai", fromName: "Colin", subject: "Robin Orscheln demo" }),
    booked
  );
  assert.equal(internal.reason, "automated_noise");
});

test("only actionable calendar and Calendly notices route to Mia", async () => {
  const booked = lookups({
    findBookedProspects: async () => [
      { name: "Robin Orscheln", email: "robin@example.com", phone: null },
      { name: "Debra Carpluk", email: "debra@example.com", phone: null },
    ].map(scheduled),
  });
  const accepted = await decideEmailFilter(
    mail({
      fromEmail: "calendar-notification@google.com",
      fromName: "Google Calendar",
      subject: "Accepted: Robin Orscheln and Colin Schofield",
      preview: "Robin Orscheln accepted this invitation.",
    }),
    booked
  );
  assert.equal(accepted.action, "skip_noise");
  assert.equal(accepted.reason, "routine_calendar_notice");

  const declined = await decideEmailFilter(
    mail({
      fromEmail: "calendar-notification@google.com",
      fromName: "Google Calendar",
      subject: "Declined: Robin Orscheln and Colin Schofield",
      preview: "Robin Orscheln declined this invitation.",
    }),
    booked
  );
  assert.equal(declined.action, "route_to_mia");

  const bookedNotice = await decideEmailFilter(
    mail({
      fromEmail: "notifications@calendly.com",
      fromName: "Calendly",
      subject: "New Event: DEMO BOOKED! Robin Orscheln",
      preview: "Robin Orscheln reconfirmed a Zoom meeting.",
    }),
    booked
  );
  assert.equal(bookedNotice.reason, "routine_calendar_notice");

  const canceled = await decideEmailFilter(
    mail({
      fromEmail: "notifications@calendly.com",
      subject: "Canceled: Debra Carpluk and Colin",
      preview: "Debra Carpluk cancelled.",
    }),
    booked
  );
  assert.equal(canceled.action, "route_to_mia");

  const updated = await decideEmailFilter(
    mail({
      fromEmail: "calendar-notification@google.com",
      subject: "Updated invitation: Robin Orscheln and Colin",
      preview: "Robin Orscheln",
    }),
    booked
  );
  assert.equal(updated.action, "route_to_mia");

  const training = await decideEmailFilter(
    mail({
      fromEmail: "notifications@calendly.com",
      subject: "Canceled: Grassfed SDR Training",
      preview: "Zoom link inside. Grassfed coaching.",
    }),
    booked
  );
  assert.equal(training.action, "skip_noise");
  assert.equal(training.reason, "hiring_or_ops");
});

test("prospect-sent Accepted RSVPs are suppressed and declines and human replies still route", async () => {
  const booked = lookups({
    findBookedProspects: async () => [
      { name: "Rich Gailey", email: "rich@gaileyenterprises.com", phone: null },
    ].map(scheduled),
  });
  const accepted = await decideEmailFilter(
    mail({
      fromEmail: "rich@gaileyenterprises.com",
      fromName: "Rich Gailey",
      subject: "Accepted: Rich Gailey and Matthew Schofield @ Grassfed Demo",
      preview: "Rich Gailey accepted this invitation.",
    }),
    booked
  );
  assert.equal(accepted.action, "skip_noise");
  assert.equal(accepted.reason, "routine_calendar_notice");

  const reAccepted = await decideEmailFilter(
    mail({
      fromEmail: "rich@gaileyenterprises.com",
      fromName: "Rich Gailey",
      subject: "Re: Accepted: Rich Gailey and Matthew Schofield",
    }),
    booked
  );
  assert.equal(reAccepted.reason, "routine_calendar_notice");

  const declined = await decideEmailFilter(
    mail({
      fromEmail: "rich@gaileyenterprises.com",
      fromName: "Rich Gailey",
      subject: "Declined: Rich Gailey and Matthew Schofield @ Grassfed Demo",
      preview: "Rich Gailey declined this invitation.",
    }),
    booked
  );
  assert.equal(declined.action, "route_to_mia");
  assert.equal(declined.reason, "calendar_cancel");

  const human = await decideEmailFilter(
    mail({
      fromEmail: "rich@gaileyenterprises.com",
      fromName: "Rich Gailey",
      subject: "Hey, I accepted the invite earlier but need to move it to 3pm",
      body: "Hey, I accepted the invite earlier but need to move it to 3pm",
    }),
    booked
  );
  assert.equal(human.action, "route_to_mia");
  assert.equal(human.reason, "demo_request");
});

test("SDR subjects skip even when the sender is a booked prospect", async () => {
  const booked = lookups({
    findBookedProspects: async () => [
      { name: "Trainee Kim", email: "kim.geary@coldwellbankermoves.com", phone: null },
    ].map(scheduled),
  });
  const kickoff = await decideEmailFilter(
    mail({
      fromEmail: "kim.geary@coldwellbankermoves.com",
      fromName: "Trainee Kim",
      subject: "Grassfed SDR Kickoff",
      body: "See you there.",
    }),
    booked
  );
  assert.equal(kickoff.action, "skip_noise");
  assert.equal(kickoff.reason, "hiring_or_ops");

  const comp = await decideEmailFilter(
    mail({
      fromEmail: "kim.geary@coldwellbankermoves.com",
      subject: "Re: (*Comp Guide) Grassfed SDR Compensation Breakdown",
    }),
    booked
  );
  assert.equal(comp.action, "skip_noise");
  assert.equal(comp.reason, "hiring_or_ops");

  const signature = await decideEmailFilter(
    mail({
      fromEmail: "kim.geary@coldwellbankermoves.com",
      fromName: "Trainee Kim",
      subject: "Tomorrow's call",
      preview: "Still on for the demo?",
      body: "Still on for the demo?\n--\nWe're hiring! Please DocuSign the packet in my signature.",
    }),
    booked
  );
  assert.equal(signature.action, "route_to_mia");
  assert.equal(signature.reason, "demo_reply");
});

test("closer phone numbers in a calendar body do not match a prospect", () => {
  assert.equal(
    matchBookedProspect(
      mail({
        fromEmail: "billing@spotlightpixel.com",
        fromName: "Spotlight",
        subject: "Your listing",
        body: "Call 774-275-8299 about the listing.",
      }),
      [{ name: "Vendor Lead", email: "vendor@example.com", phone: "7742758299" }],
      { SENDBLUE_INTERNAL_GROUPS: "closers:+17742758299,+15550001111" }
    ),
    null
  );
});

test("closer account email counts when To and Cc omit the inbox", () => {
  assert.equal(
    hitsCloserInbox(
      mail({
        toEmails: ["alias-forward@example.com"],
        ccEmails: [],
        accountEmail: "colin@grsfd.co",
      })
    ),
    true
  );
  assert.equal(
    hitsCloserInbox(
      mail({
        toEmails: ["someone@example.com"],
        ccEmails: [],
        accountId: "acct-colin",
      }),
      { MISSIVE_CLOSER_ACCOUNT_IDS: "acct-colin,acct-matthew" }
    ),
    true
  );
  assert.equal(
    hitsCloserInbox(mail({ toEmails: ["someone@example.com"], ccEmails: [] })),
    false
  );
});

test("partial payloads do not copy conversation.authors onto the sender", () => {
  const parsed = parseIncomingEmailPayload({
    rule: { type: "incoming_email" },
    conversation: {
      id: "c-partial",
      authors: [{ name: "Colin Schofield", address: "colin@grsfd.co" }],
      latest_message: "m-partial",
    },
  });
  assert.equal(parsed?.messageId, "m-partial");
  assert.equal(parsed?.fromEmail, null);
  assert.equal(parsed?.fromName, null);
});

test("cold freelance pitch offering a demo video is skipped as noise", async () => {
  const pitch = mail({
    fromEmail: "jameslee@freelancerportfolio.org",
    fromName: "James Lee",
    subject: "Retried campaign builds and paying twice for enrichment",
    preview: "I put together a demo video of a Node/Kafka pipeline.",
    body: "Happy to send a Loom video of the enrichment retry work.",
  });
  assert.equal(looksLikeColdFreelancePitch(pitch), true);

  const d = await decideEmailFilter(pitch, lookups(), {
    classifyUnknown: async () => true,
  });
  assert.equal(d.action, "skip_noise");
  assert.equal(d.reason, "cold_freelance_pitch");
  assert.equal(d.usedAi, undefined);

  const prompt = buildAiTriagePrompt(pitch);
  assert.match(prompt, /unsolicited freelance, developer, or agency cold pitch/);
  assert.match(prompt, /demo video or Loom video/);
});

test("booked prospect match still routes even if the reply mentions a demo video", async () => {
  const d = await decideEmailFilter(
    mail({
      fromEmail: "jane@example.com",
      fromName: "Jane Doe",
      subject: "Tomorrow's call",
      preview: "Can you resend the demo video from last time?",
    }),
    lookups(),
    { classifyUnknown: async () => false }
  );
  assert.equal(d.action, "route_to_mia");
  assert.equal(d.reason, "demo_reply");
});

test("live routing applies Demo Emails and parent Demos together", async () => {
  const calls: string[][] = [];
  const routed = await applyEmailFilterMutations({
    live: true,
    decision: { action: "route_to_mia", reason: "booked_prospect_match" },
    email: mail({ conversationId: "conv-demo", messageType: "email" }),
    labelIds: ["label-mia-demo", "label-mia-inbox"],
    mutations: {
      label: async (_id, labelIds) => {
        calls.push(labelIds);
        return true;
      },
    },
  });
  assert.equal(routed.labeled, true);
  assert.deepEqual(calls, [["label-mia-demo", "label-mia-inbox"]]);
});

test("live routing without parent Demos stays Demo Emails only", async () => {
  const calls: string[][] = [];
  const routed = await applyEmailFilterMutations({
    live: true,
    decision: { action: "route_to_mia", reason: "booked_prospect_match" },
    email: mail({ conversationId: "conv-demo", messageType: "email" }),
    labelId: "label-mia-demo",
    mutations: {
      label: async (_id, labelIds) => {
        calls.push(labelIds);
        return true;
      },
    },
  });
  assert.equal(routed.labeled, true);
  assert.deepEqual(calls, [["label-mia-demo"]]);
});

test("provider event identity beats contact matches, including the same prospect rebooking", async () => {
  const current = { ...scheduled(prospects[0]), calendarEventId: "calendly_current" };
  const other = { ...scheduled(prospects[1]), calendarEventId: "calendly_other" };
  const lookup = lookups({ findBookedProspects: async () => [other, current] });
  const cancel = mail({
    fromName: "Calendly", fromEmail: "notifications@calendly.com",
    subject: "Canceled: Jane Doe", body: "This event has been canceled.",
    calendlyEventId: "current",
  });
  assert.equal((await decideEmailFilter(cancel, lookup)).demo?.key, current.key);
  assert.equal((await decideEmailFilter({ ...cancel, calendlyEventId: "prior" }, lookup)).action, "skip");
  const noName = { ...cancel, subject: "Canceled: Demo", calendlyEventId: "other" };
  assert.equal((await decideEmailFilter(noName, lookup)).demo?.key, other.key);
});

test("a superseded Calendly cancellation cannot become a standalone event", async () => {
  const message = mail({
    fromName: "Calendly", fromEmail: "notifications@calendly.com",
    subject: "Canceled: Grassfed Demo with Jane Doe on 31 December 2026",
    body: "Invitee Email: jane@example.com Event Date/Time: 01:00pm - Thursday, 31 December 2026 (Eastern Time - US & Canada)",
    calendlyEventId: "prior",
  });
  const none = lookups({ findBookedProspects: async () => [], hasBookingForCalendlyEvent: async id => id === "prior" });
  assert.equal((await decideEmailFilter(message, none)).action, "skip");
  assert.equal((await decideEmailFilter({ ...message, calendlyEventId: "unseen" }, none)).kind, "cancel");
  const moved = { ...scheduled(prospects[0]), demoDate: new Date("2027-01-08T21:00Z") };
  assert.equal((await decideEmailFilter(message, lookups({ findBookedProspects: async () => [moved] }))).action, "skip");
});

test("calendar notices use the exact attendee address and check the responding guest", async () => {
  const gcal = mail({
    fromName: "Google Calendar", fromEmail: "calendar-notification@google.com",
    subject: "Declined: Grassfed Demo", body: "jane@example.com declined this invitation.",
  });
  assert.equal((await decideEmailFilter(gcal, lookups())).kind, "cancel");
  assert.equal((await decideEmailFilter({ ...gcal, body: "otherjane@example.com declined this invitation." }, lookups())).action, "skip");
  assert.equal((await decideEmailFilter({
    ...gcal, subject: "Declined: Jane Doe and Colin", body: "Other Guest declined this invitation.",
  }, lookups())).action, "skip_noise");
  const reply = { ...gcal, subject: "Updated invitation: Jane Doe", body: "Other Guest declined this invitation." };
  assert.equal((await decideEmailFilter(reply, lookups())).kind, "update");
});

test("late provider RSVP outranks update controls, quoted and unrelated content stays out", async () => {
  const header = "Here is your event information. ".repeat(20);
  const update = mail({ fromEmail: "calendar-notification@google.com", fromName: "Google Calendar",
    subject: "Updated invitation: Jane Doe" });
  for (const [tail, kind] of [
    ["Jane Doe declined this invitation.", "cancel"],
    ["Cancel or reschedule the appointment here", "update"],
    ["On Monday morning Colin wrote:\nJane Doe declined this invitation.", "update"],
  ]) {
    assert.equal((await decideEmailFilter({ ...update, body: header + tail }, lookups())).kind, kind);
  }
});

test("an alternate address answering an outbound change question may use RFC reply headers", async () => {
  const reply = mail({ fromEmail: "personal@example.net", fromName: null, headers: { "In-Reply-To": "<a@example.org>" },
    subject: "Times", body: "Sure" });
  const decision = await decideEmailFilter(reply, lookups({
    threadEvidence: async () => ({ recipients: ["jane@example.com"], previous: "Could we reschedule to Friday?" }),
  }));
  assert.equal(decision.kind, "request");
  assert.equal(decision.demo?.email, "jane@example.com");
});

test("a human request nested in an accepted invitation is still a change", async () => {
  const reply = mail({ subject: "Re: Accepted: Demo", body: "Could we move it to Friday?" });
  assert.equal((await decideEmailFilter(reply, lookups())).kind, "request");
  const clientFault = lookups({ findClientByEmail: async e => {
    if (e === "jane@example.com") throw new Error("temporary failure");
    return null;
  } });
  assert.equal((await decideEmailFilter({ ...reply, fromEmail: "personal@example.org" }, clientFault)).reason, "client_lookup_failed");
});

test("only an explicit change verdict may promote ambiguous linked mail into Demos", async () => {
  const msg = mail({ subject: "Question", body: "What about a rain check?" });
  const verdict = parseAiTriageResponse('{"route_to_mia":true,"change_requested":true}');
  assert.equal(verdict, "request");
  assert.equal((await decideEmailFilter(msg, lookups(), { classifyUnknown: async () => verdict })).kind, "request");
  assert.equal((await decideEmailFilter(msg, lookups(), { classifyUnknown: async () => true })).kind, "reply");
  assert.equal(parseAiTriageResponse('{"route_to_mia":false,"change_requested":true}'), false);
  assert.notEqual(parseAiTriageResponse('{"route_to_mia":true,"change_requested":"true"}'), "request");
});

test("a short reschedule reply can inherit an old RSVP subject, but not a stale event's question", async () => {
  const reply = mail({ subject: "Re: Accepted: Demo", body: "Sure" });
  const lookup = (demoKey: string) => lookups({
    threadEvidence: async () => ({ demoKey, previous: "Can we reschedule to Friday?" }),
  });
  assert.equal((await decideEmailFilter(reply, lookup("Jane Doe"))).kind, "request");
  assert.notEqual((await decideEmailFilter(reply, lookup("prior-booking"))).kind, "request");
});
