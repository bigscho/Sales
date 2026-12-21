import assert from "node:assert/strict";
import test from "node:test";
import {
  applyEmailFilterMutations,
  decideEmailFilter,
  emailFilterAutoCloseEnabled,
  emailFilterEnabled,
  isAutomatedNoise,
  isClosableEmailConversation,
  isNonDemoBookedProspect,
  isSendBlueOrCustomChannel,
  looksLikeHiringOrOps,
  matchBookedProspect,
  parseAiTriageResponse,
  parseIncomingEmailPayload,
  shouldAutoCloseDecision,
  type BookedProspect,
  type EmailFilterLookups,
  type IncomingEmail,
} from "./email-filter";

const prospects: BookedProspect[] = [
  { name: "Jane Doe", email: "jane@example.com", phone: "4258706396" },
  { name: "John Smith", email: "john@brokerage.com", phone: "3135550199" },
];

function lookups(over: Partial<EmailFilterLookups> = {}): EmailFilterLookups {
  return {
    findClientByEmail: async () => null,
    findClientByName: async () => null,
    findBookedProspects: async () => prospects,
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

test("auto-close defaults on in live mode and respects the independent kill switch", () => {
  assert.equal(emailFilterAutoCloseEnabled({}), false);
  assert.equal(emailFilterAutoCloseEnabled({ MISSIVE_EMAIL_FILTER_ENABLED: "true" }), true);
  assert.equal(
    emailFilterAutoCloseEnabled({
      MISSIVE_EMAIL_FILTER_ENABLED: "true",
      MISSIVE_EMAIL_FILTER_AUTO_CLOSE: "false",
    }),
    false
  );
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
  assert.equal(d.reason, "booked_prospect_match");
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

test("AI triage fallback routes genuine demo doubt and fail-safes on errors", async () => {
  const unknown = mail({
    fromEmail: "agent.personal@gmail.com",
    fromName: "Alex Agent",
    subject: "Question about the Grassfed demo",
    preview: "Can we move the call?",
  });
  const yes = await decideEmailFilter(unknown, lookups(), {
    classifyUnknown: async () => true,
  });
  assert.equal(yes.action, "route_to_mia");
  assert.equal(yes.usedAi, true);

  const no = await decideEmailFilter(unknown, lookups(), {
    classifyUnknown: async () => false,
  });
  assert.equal(no.action, "skip");

  const boom = await decideEmailFilter(unknown, lookups(), {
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

test("Alim Muhammad hiring/contract/bank-details mail is hard-excluded even with a booked name match", async () => {
  const alimProspects: BookedProspect[] = [
    { name: "Alim Muhammad", email: "alim@example.com", phone: "3135550100" },
    { name: "Robin Orscheln", email: "robin@example.com", phone: null },
  ];
  const alimLookups = lookups({ findBookedProspects: async () => alimProspects });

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
  assert.equal(shouldAutoCloseDecision(contract), true);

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
  assert.equal(shouldAutoCloseDecision(bank), true);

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
  assert.equal(shouldAutoCloseDecision(d), true);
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
      ],
    })
  );
  assert.equal(d.action, "route_to_mia");
  assert.equal(d.matchedProspect, "Robin Orscheln");
  assert.equal(shouldAutoCloseDecision(d), false);
});

test("looksLikeHiringOrOps catches contractor and digest subjects", () => {
  assert.equal(looksLikeHiringOrOps(mail({ subject: "CONTRACT NEGOTIATION" })), true);
  assert.equal(looksLikeHiringOrOps(mail({ subject: "Re: Bank Details Adjustment" })), true);
  assert.equal(
    looksLikeHiringOrOps(mail({ subject: "Declined: Robin Orscheln and Colin Schofield" })),
    false
  );
});

test("live mode auto-closes rejected email and labels matched demo mail", async () => {
  const calls: string[] = [];
  const mutations = {
    label: async (id: string, labelId: string) => {
      calls.push(`label:${id}:${labelId}`);
      return true;
    },
    close: async (id: string) => {
      calls.push(`close:${id}`);
      return true;
    },
  };

  const rejected = await decideEmailFilter(
    mail({
      fromEmail: "invoice@stripe.com",
      fromName: "Stripe",
      subject: "Your receipt",
      messageType: "email",
    }),
    lookups()
  );
  const closed = await applyEmailFilterMutations({
    live: true,
    autoCloseEnabled: true,
    decision: rejected,
    email: mail({
      conversationId: "conv-reject",
      fromEmail: "invoice@stripe.com",
      messageType: "email",
    }),
    labelId: "label-mia",
    mutations,
  });
  assert.equal(closed.closed, true);
  assert.equal(closed.labeled, false);
  assert.deepEqual(calls, ["close:conv-reject"]);

  calls.length = 0;
  const routed = await applyEmailFilterMutations({
    live: true,
    autoCloseEnabled: true,
    decision: { action: "route_to_mia", reason: "booked_prospect_match" },
    email: mail({ conversationId: "conv-demo", messageType: "email" }),
    labelId: "label-mia",
    mutations,
  });
  assert.equal(routed.labeled, true);
  assert.equal(routed.closed, false);
  assert.deepEqual(calls, ["label:conv-demo:label-mia"]);
});

test("dry-run mode performs zero label or close mutations", async () => {
  const calls: string[] = [];
  const mutations = {
    label: async () => {
      calls.push("label");
      return true;
    },
    close: async () => {
      calls.push("close");
      return true;
    },
  };
  const logs: Array<Record<string, unknown> | undefined> = [];
  const rejected = await applyEmailFilterMutations({
    live: false,
    autoCloseEnabled: false,
    decision: { action: "skip_noise", reason: "hiring_or_ops" },
    email: mail({ conversationId: "conv-1", messageType: "email" }),
    labelId: "label-mia",
    mutations,
    log: (_msg, extra) => {
      logs.push(extra);
    },
  });
  const routed = await applyEmailFilterMutations({
    live: false,
    autoCloseEnabled: false,
    decision: { action: "route_to_mia", reason: "booked_prospect_match" },
    email: mail({ conversationId: "conv-2", messageType: "email" }),
    labelId: "label-mia",
    mutations,
    log: (_msg, extra) => {
      logs.push(extra);
    },
  });
  assert.deepEqual(calls, []);
  assert.equal(rejected.disposition, "would_close");
  assert.equal(routed.disposition, "would_route");
  assert.equal(rejected.closed, false);
  assert.equal(routed.labeled, false);
  assert.equal(logs[0]?.disposition, "would_close");
  assert.equal(logs[1]?.disposition, "would_route");
});

test("SendBlue / custom-channel conversations are never auto-closed", async () => {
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
  assert.equal(isClosableEmailConversation(sendblue, { MISSIVE_CUSTOM_CHANNEL_ID: "chan-1" }), false);

  const calls: string[] = [];
  const result = await applyEmailFilterMutations({
    live: true,
    autoCloseEnabled: true,
    decision: { action: "skip_noise", reason: "automated_noise" },
    email: sendblue,
    env: { MISSIVE_CUSTOM_CHANNEL_ID: "chan-1" },
    mutations: {
      label: async () => {
        calls.push("label");
        return true;
      },
      close: async () => {
        calls.push("close");
        return true;
      },
    },
  });
  assert.equal(result.closed, false);
  assert.deepEqual(calls, []);
});

test("fail-open on AI/DB error never auto-closes an unknown human email", async () => {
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
  assert.equal(shouldAutoCloseDecision(dbFail), false);

  const aiFail = await decideEmailFilter(unknown, lookups(), {
    classifyUnknown: async () => {
      throw new Error("timeout");
    },
  });
  assert.equal(aiFail.reason, "ai_failed");
  assert.equal(shouldAutoCloseDecision(aiFail), false);

  const calls: string[] = [];
  for (const decision of [dbFail, aiFail]) {
    const result = await applyEmailFilterMutations({
      live: true,
      autoCloseEnabled: true,
      decision,
      email: unknown,
      mutations: {
        label: async () => {
          calls.push("label");
          return true;
        },
        close: async () => {
          calls.push("close");
          return true;
        },
      },
    });
    assert.equal(result.closed, false);
    assert.equal(result.disposition, "leave_open");
  }
  assert.deepEqual(calls, []);
});
