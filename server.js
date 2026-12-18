require("dotenv").config();

const express = require("express");
const twilio = require("twilio");
const { createClient } = require("@supabase/supabase-js");
const cors = require("cors");

const app = express();

app.use(
  cors({
    origin: [
      "http://localhost:5173",
      "http://localhost:5174",
      "https://pyles-inbox.vercel.app",
      "https://pyles-inbox.vercel.app/",
      "https://inbox.pylesautomation.com",
    ],
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);

app.use(express.json({verify:(req,_res,body)=>{if(req.url?.startsWith('/cleaning-tools/'))req.rawBody=body.toString('utf8');}}));
app.use(express.urlencoded({ extended: false }));

const twilioClient = twilio(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN,
  { autoRetry: false }
);

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const PUBLIC_BASE_URL =
  process.env.PUBLIC_BASE_URL || "https://salon-proxy.onrender.com";

// ClearSunday controlled messaging is opt-in per salon; no dispatcher is started.
const { createRepository, createSecurity, createControlledRouter } = require("./messaging/controlledMessaging");
const controlledSalonIds = (process.env.INBOX_CONTROLLED_SALON_IDS || "")
  .split(",").map(value => value.trim()).filter(Boolean);
const controlledSalonSet = new Set(controlledSalonIds);
const {createPricingRepository,createPricingService}=require('./services/cleaningPricing');
const {createCleaningPricingRouter}=require('./routes/cleaningPricing');
const cleaningPricing=createPricingService({repository:createPricingRepository(supabase),allowProductionActivation:process.env.CLEANING_PRICING_ACTIVATION_ENABLED==='true'});
app.use(createCleaningPricingRouter({supabase,service:cleaningPricing,databaseProjectRef:new URL(process.env.SUPABASE_URL).hostname.split('.')[0],enabledSalonIds:(process.env.CLEANING_SETTINGS_SALON_IDS||'').split(',').filter(Boolean)}));
// No setting or environment flag can expose an unbound/sans-auth booking tool.
// A separately reviewed signed session/evidence/provider binding is required.
const cleaningConnections=require('./services/cleaningConnections').createCleaningConnections({supabase,twilioClient,recordDiagnostic:event=>console.error(JSON.stringify(event))});
// Independent of customer dispatch, Retell budgets, handling mode and booking permissions.
if(controlledSalonSet.has(cleaningConnections.salon)&&process.env.CLEANING_SENDER){
  const account=process.env.TWILIO_ACCOUNT_SID;
  const alerts=require('./services/cleaningOwnerAlerts').createOwnerAlerts({
    db:supabase,client:twilioClient,salon:cleaningConnections.salon,account,
    sender:process.env.CLEANING_SENDER,publicBaseUrl:PUBLIC_BASE_URL,
    recordDiagnostic:event=>console.error(JSON.stringify(event))
  });
  app.post('/cleaning-owner-status',createSecurity({supabase,authToken:process.env.TWILIO_AUTH_TOKEN,
    accountSid:account,publicBaseUrl:PUBLIC_BASE_URL}).signature,alerts.callback);
  setInterval(alerts.tick,5000).unref();
}
const staffRepository=cleaningConnections.staffRepository,staffNotifications=cleaningConnections.staffNotifications,cleaningCustomerRuntime=cleaningConnections.customerRuntime;
app.use('/internal/cleaning',cleaningConnections.router);
app.use(require('./routes/cleaningWaitlist').createWaitlistRouter({supabase,repository:cleaningConnections.waitlistRepository,enabledSalonIds:(process.env.CLEANING_SETTINGS_SALON_IDS||'').split(',').filter(Boolean)}));
app.use(require('./routes/cleaningStaffStatus').createStaffStatusRouter({repository:staffRepository,notifications:staffNotifications,enabledSalonIds:cleaningConnections.staffSalonIds,verifyProviderMessage:cleaningConnections.staffVerifier,
 security:createSecurity({supabase,authToken:process.env.TWILIO_AUTH_TOKEN,accountSid:process.env.TWILIO_ACCOUNT_SID,publicBaseUrl:PUBLIC_BASE_URL})}));
app.use('/cleaning-tools',require('./routes/cleaningQuoteTools').createCleaningQuoteToolsRouter({enabled:cleaningConnections.toolsEnabled,tools:cleaningCustomerRuntime,
 authenticateRetell:require('./messaging/retellToolAuthentication').createRetellToolAuthentication({apiKey:process.env.RETELL_API_KEY})}));
if(cleaningConnections.enabled){const timer=setInterval(()=>cleaningConnections.tick().catch(()=>{}),5000);timer.unref();}

app.use(require('./routes/cleaningOperations').createCleaningOperationsRouter({supabase,operations:cleaningCustomerRuntime.operations,enabledSalonIds:controlledSalonIds}));

const controlledRepository = createRepository(supabase);
// Record START through the existing signed inbound path before the legacy router.
// No provider send. Database usage/recipient gates also apply to evidence claims.
app.use(require('./messaging/hostedReconsent').createHostedReconsent({supabase,repository:controlledRepository,
 salonId:cleaningConnections.salon,enabled:process.env.INBOX_PROVIDER_EVIDENCE_ENABLED==='true',twilioClient,
 security:createSecurity({supabase,authToken:process.env.TWILIO_AUTH_TOKEN,accountSid:process.env.TWILIO_ACCOUNT_SID,publicBaseUrl:PUBLIC_BASE_URL}),
 recordDiagnostic:event=>console.error(JSON.stringify(event))}).router);
const { createTwilioAdapter, createRetellTransport, createBookingEvidenceBridge } = require('./messaging/providerAdapters');
const { createControlledRuntime } = require('./messaging/controlledRuntime');
const runtimeEnabled = process.env.INBOX_PROVIDER_RUNTIME_ENABLED === 'true';
const evidenceEnabled = process.env.INBOX_PROVIDER_EVIDENCE_ENABLED === 'true';
const controlledSms = createTwilioAdapter({client: twilioClient, repository: controlledRepository,
  recordDiagnostic:event=>console.error(JSON.stringify(event)),
  publicBaseUrl: process.env.PUBLIC_BASE_URL, enabled: runtimeEnabled, lookupEnabled:evidenceEnabled,
  allowedRecipients: (process.env.INBOX_TEST_RECIPIENTS || '').split(',').filter(Boolean),
  maxSends: Number(process.env.INBOX_TEST_MAX_SENDS || 0)});
const controlledRuntime = createControlledRuntime({enabled:runtimeEnabled, repository:controlledRepository,
  cleaningRuntime:cleaningCustomerRuntime,cleaningSalonIds:[], // No customer activation/mapping approved.
  recordDiagnostic:event=>console.error(JSON.stringify(event)),
  supabase, salonIds:controlledSalonIds.filter(id=>id!==cleaningConnections.salon), sms:controlledSms,
  transport:createRetellTransport({apiKey:process.env.RETELL_API_KEY,enabled:runtimeEnabled,maxRequests:Number(process.env.INBOX_TEST_MAX_RETELL_REQUESTS||0)}),
  // No cleaning pricing/approval/schedule assumptions: mutation remains closed.
  booking:{mode:'external',readState:async()=>({status:'pending'}),authorize:async()=>({allowed:false}),book:async()=>{throw Error('CLEANING_BOOKING_NOT_CONFIGURED');}},
  googleEvidence:createBookingEvidenceBridge({url:process.env.INBOX_BOOKING_EVIDENCE_URL,key:process.env.INTERNAL_API_KEY,enabled:evidenceEnabled})});
const controlledRouterFor = runtime => createControlledRouter({
  repository: controlledRepository, supabase, enabledSalonIds: controlledSalonIds,
  chatAdapter: runtime.chatAdapter, reconciler: runtime.reconciler,
  security: createSecurity({ supabase, authToken: process.env.TWILIO_AUTH_TOKEN,
    accountSid: process.env.TWILIO_ACCOUNT_SID, publicBaseUrl: process.env.PUBLIC_BASE_URL }),
});
const cleaningControlledRouter=controlledRouterFor(cleaningConnections.runtime),otherControlledRouter=controlledRouterFor(controlledRuntime);
// Only ClearSunday's authenticated dashboard actions use its provider composition.
// Signed inbound/status processing is shared; other tenants retain their adapter.
app.use((req,res,next)=>(req.body?.salon_id===cleaningConnections.salon?cleaningControlledRouter:otherControlledRouter)(req,res,next));
if(runtimeEnabled){
  // No startup dispatch and no provider retry. Uncertain work is excluded by DB receipts.
  const timer=setInterval(()=>{controlledRuntime.tick().catch(()=>{});},5000);timer.unref();
}


const COMPLIANCE_FOOTER = "Reply STOP to opt out.";

function stripComplianceFooter(message) {
  if (!message) return "";

  return String(message)
    .replace(/reply stop to opt out\.?/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function buildFinalSmsMessage(message) {
  const cleanedMessage = stripComplianceFooter(message);

  if (!cleanedMessage) return COMPLIANCE_FOOTER;

  return `${cleanedMessage} ${COMPLIANCE_FOOTER}`;
}

function getMessageStatusCallbackUrl() {
  return `${PUBLIC_BASE_URL}/message-status-webhook`;
}

function getFriendlyStatusFailure(errorCode, errorMessage) {
  const code = errorCode ? String(errorCode) : null;
  const message = errorMessage || "Message failed to deliver.";

  const friendlyReasons = {
    "21610": "This customer has opted out by replying STOP.",
    "21612": "The phone number is not reachable by SMS.",
    "21614": "This number cannot receive SMS messages.",
    "30003": "The phone appears unreachable or powered off.",
    "30004": "The message was blocked by the carrier.",
    "30005": "The destination number is unknown or inactive.",
    "30006": "The destination number may be a landline or unreachable.",
    "30007": "Carrier filtering blocked the message.",
    "30008": "Twilio could not deliver the message.",
    "30034": "Carrier filtering or messaging compliance blocked the message.",
  };

  return code
    ? friendlyReasons[code] || `Twilio error ${code}: ${message}`
    : message;
}

async function getAdminUserFromRequest(req) {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.replace("Bearer ", "");

  if (!token) {
    return null;
  }

  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser(token);

  if (userError || !user) {
    console.error("Admin auth user error:", userError);
    return null;
  }

  const { data: adminUser, error: adminError } = await supabase
    .from("admin_users")
    .select("id")
    .eq("user_id", user.id)
    .maybeSingle();

  if (adminError) {
    console.error("Admin lookup error:", adminError);
    return null;
  }

  if (!adminUser) {
    return null;
  }

  return user;
}

function generateCode() {
  return Math.floor(10000 + Math.random() * 90000).toString();
}

function normalizePhoneNumber(value) {
  const raw = String(value || "").trim();

  if (raw.startsWith("+")) {
    return raw.replace(/[^\d+]/g, "");
  }

  const digits = raw.replace(/\D/g, "");

  if (digits.length === 10) {
    return `+1${digits}`;
  }

  if (digits.length === 11 && digits.startsWith("1")) {
    return `+${digits}`;
  }

  return raw;
}

function getFriendlySendError(error) {
  const code = error?.code ? String(error.code) : null;
  const message = error?.message || "Message failed to send.";

  const friendlyReasons = {
    "21211": "Invalid phone number.",
    "21408": "Twilio is not allowed to send messages to this region.",
    "21610": "This customer has opted out by replying STOP.",
    "21612": "The phone number is not reachable by SMS.",
    "21614": "This number cannot receive SMS messages.",
    "30003": "The phone appears unreachable or powered off.",
    "30004": "The message was blocked by the carrier.",
    "30005": "The destination number is unknown or inactive.",
    "30006": "The destination number may be a landline or unreachable.",
    "30007": "Carrier filtering blocked the message.",
    "30008": "Twilio could not deliver the message.",
    "30034": "Carrier filtering or messaging compliance blocked the message.",
  };

  return {
    error: "Message failed to send.",
    failure_reason: code
      ? friendlyReasons[code] || `Twilio error ${code}: ${message}`
      : message,
    twilio_code: code,
    twilio_message: message,
  };
}

function isSalonOpen(salon) {
  if (salon.always_open === true) {
    return true;
  }

  const timezone = salon.timezone || "America/Los_Angeles";
  const now = new Date();

  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour12: false,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(now);

  const weekdayText = parts.find((p) => p.type === "weekday")?.value;
  const hour = parts.find((p) => p.type === "hour")?.value;
  const minute = parts.find((p) => p.type === "minute")?.value;

  const dayMap = {
    Sun: "0",
    Mon: "1",
    Tue: "2",
    Wed: "3",
    Thu: "4",
    Fri: "5",
    Sat: "6",
  };

  const today = dayMap[weekdayText];
  const currentTime = `${hour}:${minute}`;
  const openDays = String(salon.open_days || "")
    .split(",")
    .map((day) => day.trim())
    .filter(Boolean);

  const openTime = salon.open_time || "09:00";
  const closeTime = salon.close_time || "17:00";

  if (!today || !openDays.includes(today)) return false;

  if (openTime <= closeTime) {
    return currentTime >= openTime && currentTime <= closeTime;
  }

  return currentTime >= openTime || currentTime <= closeTime;
}

async function getOrCreateConversation(salon, customerNumber) {
  const now = new Date().toISOString();

  let { data: convo, error: convoLookupError } = await supabase
    .from("conversations")
    .select("*")
    .eq("salon_id", salon.id)
    .eq("customer_number", customerNumber)
    .order("last_activity_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (convoLookupError) {
    console.error("Conversation lookup error:", convoLookupError);
    return null;
  }

  if (convo) {
    if (convo.status === "closed") {
      const { data: reopenedConvo, error: reopenError } = await supabase
        .from("conversations")
        .update({
          status: "open",
          last_activity_at: now,
          last_reopened_at: now,
        })
        .eq("id", convo.id)
        .select()
        .single();

      if (reopenError) {
        console.error("Conversation reopen error:", reopenError);
        return convo;
      }

      return reopenedConvo;
    }

    return convo;
  }

  const code = generateCode();

  const { data, error: insertError } = await supabase
    .from("conversations")
    .insert({
      salon_id: salon.id,
      customer_number: customerNumber,
      thread_code: code,
      status: "open",
      unread_count: 0,
      last_activity_at: now,
      last_message_direction: null,
      last_message_send_status: null,
      last_message_failure_reason: null,
      last_message_twilio_sid: null,
    })
    .select()
    .single();

  if (insertError || !data) {
    console.error("Conversation insert error:", insertError);
    return null;
  }

  return data;
}

async function hasRecentAutomatedOutboundMessage({
  salon,
  customerNumber,
  message,
  minutes = 5,
}) {
  const cutoffTime = new Date(Date.now() - minutes * 60 * 1000).toISOString();

  const { data, error } = await supabase
    .from("message_logs")
    .select("id")
    .eq("salon_id", salon.id)
    .eq("direction", "outbound")
    .eq("from_number", salon.twilio_number)
    .eq("to_number", customerNumber)
    .eq("body", message)
    .gte("created_at", cutoffTime)
    .limit(1);

  if (error) {
    console.error("Duplicate check error:", error);
    return false;
  }

  return data && data.length > 0;
}

async function logAutomatedOutboundMessage({
  salon,
  customerNumber,
  message,
  twilioMessage,
}) {
  const now = new Date().toISOString();

  const convo = await getOrCreateConversation(salon, customerNumber);

  if (!convo) {
    console.error("Could not create/find conversation for automated message.");
    return null;
  }

  const { error: logError } = await supabase.from("message_logs").insert({
    salon_id: salon.id,
    conversation_id: convo.id,
    direction: "outbound",
    from_number: salon.twilio_number,
    to_number: customerNumber,
    body: message,
    created_at: now,
    twilio_message_sid: twilioMessage?.sid || null,
    send_status: twilioMessage?.status || "queued",
  });

  if (logError) {
    console.error("Automated message log error:", logError);
  }

  const { data: updatedConvo, error: updateError } = await supabase
    .from("conversations")
    .update({
      status: "open",
      last_owner_reply_at: now,
      last_activity_at: now,
      last_message: message,
      last_message_direction: "outbound",
      last_message_send_status: twilioMessage?.status || "queued",
      last_message_failure_reason: null,
      last_message_twilio_sid: twilioMessage?.sid || null,
    })
    .eq("id", convo.id)
    .select()
    .single();

  if (updateError) {
    console.error("Automated conversation update error:", updateError);
    return convo;
  }

  return updatedConvo;
}

async function sendAndLogAutomatedMessage({ salon, customerNumber, message }) {
  if (salon.active === false || controlledSalonSet.has(salon.id)) return { sent: false, controlledMessaging: true };
  const finalMessage = buildFinalSmsMessage(message);

  const alreadySentRecently = await hasRecentAutomatedOutboundMessage({
    salon,
    customerNumber,
    message: finalMessage,
    minutes: 5,
  });

  if (alreadySentRecently) {
    console.log(
      `Skipped duplicate automated message to ${customerNumber}. Already sent in the last 5 minutes.`
    );

    return {
      sent: false,
      skippedDuplicate: true,
    };
  }

  const twilioMessage = await twilioClient.messages.create({
    from: salon.twilio_number,
    to: customerNumber,
    body: finalMessage,
    statusCallback: getMessageStatusCallbackUrl(),
  });

  await logAutomatedOutboundMessage({
    salon,
    customerNumber,
    message: finalMessage,
    twilioMessage,
  });

  return {
    sent: true,
    skippedDuplicate: false,
  };
}

app.get("/", (req, res) => {
  res.send("Salon proxy server is running");
});

app.post("/admin-create-client", async (req, res) => {
  try {
    const adminUser = await getAdminUserFromRequest(req);

    if (!adminUser) {
      return res.status(403).json({
        success: false,
        error: "Not authorized",
      });
    }

    const {
      business_name,
      owner_phone,
      twilio_number,
      booking_link,
      client_user_id,
      open_message,
      closed_message,
      timezone,
      open_days,
      open_time,
      close_time,
      always_open,
      owner_sms_alerts_enabled,
      auto_archive_days,
      quick_replies,
    } = req.body;

    if (
      !business_name ||
      !business_name.trim() ||
      !owner_phone ||
      !owner_phone.trim() ||
      !twilio_number ||
      !twilio_number.trim() ||
      !client_user_id ||
      !client_user_id.trim()
    ) {
      return res.status(400).json({
        success: false,
        error:
          "Business name, owner phone, Twilio number, and client user ID are required.",
      });
    }

    const { data: existingSalon, error: existingSalonError } = await supabase
      .from("salons")
      .select("id")
      .eq("twilio_number", twilio_number.trim())
      .maybeSingle();

    if (existingSalonError) {
      console.error("Existing salon lookup error:", existingSalonError);
      return res.status(500).json({
        success: false,
        error: "Could not check existing Twilio number.",
      });
    }

    if (existingSalon) {
      return res.status(409).json({
        success: false,
        error: "A salon with this Twilio number already exists.",
      });
    }

    const { data: salon, error: salonError } = await supabase
      .from("salons")
      .insert({
        business_name: business_name.trim(),
        owner_phone: owner_phone.trim(),
        twilio_number: twilio_number.trim(),
        booking_link: booking_link?.trim() || "",
        open_message: buildFinalSmsMessage(
          open_message || "Hi! Sorry we missed your call. How can we help?"
        ),
        closed_message: buildFinalSmsMessage(
          closed_message ||
            "Hi! We're currently closed but will get back to you soon."
        ),
        ring_timeout_seconds: 10,
        timezone: timezone || "America/Los_Angeles",
        open_days: open_days || "1,2,3,4,5",
        open_time: open_time || "09:00",
        close_time: close_time || "17:00",
        always_open: always_open === true,
        active: true,
        owner_sms_alerts_enabled:
          owner_sms_alerts_enabled === false ? false : true,
        auto_archive_days: Number.isFinite(Number(auto_archive_days))
          ? Number(auto_archive_days)
          : 7,
      })
      .select()
      .single();

    if (salonError || !salon || salon.active === false) {
      console.error("Admin create salon error:", salonError);
      return res.status(500).json({
        success: false,
        error: "Failed to create salon.",
      });
    }

    const { error: salonUserError } = await supabase
      .from("salon_users")
      .insert({
        user_id: client_user_id.trim(),
        salon_id: salon.id,
      });

    if (salonUserError) {
      console.error("Admin create salon user error:", salonUserError);

      await supabase.from("salons").delete().eq("id", salon.id);

      return res.status(500).json({
        success: false,
        error:
          "Salon was created, but linking the client user failed. Check the client user ID.",
      });
    }

    const cleanedQuickReplies = Array.isArray(quick_replies)
      ? quick_replies
          .map((reply, index) => ({
            salon_id: salon.id,
            label: String(reply.label || "").trim(),
            message: String(reply.message || "").trim(),
            sort_order: index + 1,
          }))
          .filter((reply) => reply.label && reply.message)
      : [];

    if (cleanedQuickReplies.length > 0) {
      const { error: quickReplyError } = await supabase
        .from("quick_replies")
        .insert(cleanedQuickReplies);

      if (quickReplyError) {
        console.error("Admin create quick replies error:", quickReplyError);
      }
    }

    return res.json({
      success: true,
      salon,
      message: "Client setup created successfully.",
    });
  } catch (error) {
    console.error("Admin create client server error:", error);

    return res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

app.post("/admin-mark-client-tested", async (req, res) => {
  try {
    const adminUser = await getAdminUserFromRequest(req);

    if (!adminUser) {
      return res.status(403).json({
        success: false,
        error: "Not authorized",
      });
    }

    const { salon_id } = req.body;

    if (!salon_id) {
      return res.status(400).json({
        success: false,
        error: "Missing salon_id.",
      });
    }

    const now = new Date().toISOString();

    const { data: salon, error } = await supabase
      .from("salons")
      .update({ last_tested_at: now })
      .eq("id", salon_id)
      .select()
      .single();

    if (error || !salon) {
      console.error("Mark client tested error:", error);
      return res.status(500).json({
        success: false,
        error: "Could not mark client as tested.",
      });
    }

    return res.json({
      success: true,
      salon,
      last_tested_at: now,
    });
  } catch (error) {
    console.error("Admin mark client tested server error:", error);
    return res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

app.post("/dashboard-send-message", async (req, res) => {
  // Request bodies are deliberately excluded from operational logs.

  const { salon_id, customer_number, message } = req.body;

  if (!salon_id || !customer_number || !message || !message.trim()) {
    return res.status(400).json({
      success: false,
      error: "Missing salon_id, customer_number, or message",
      failure_reason: "Missing salon ID, customer number, or message.",
    });
  }

  const trimmedMessage = message.trim();
  const finalMessage = trimmedMessage;

  try {
    const { data: salon, error: salonError } = await supabase
      .from("salons")
      .select("*")
      .eq("id", salon_id)
      .single();

    if (salonError || !salon || salon.active === false) {
      console.error("Salon lookup error:", salonError);
      return res.status(404).json({
        success: false,
        error: "Salon not found",
        failure_reason: "Salon not found.",
      });
    }

    const { data: convo, error: convoError } = await supabase
      .from("conversations")
      .select("*")
      .eq("salon_id", salon.id)
      .eq("customer_number", customer_number)
      .eq("status", "open")
      .single();

    if (convoError || !convo) {
      console.error("Dashboard conversation lookup error:", convoError);
      return res.status(404).json({
        success: false,
        error: "Conversation not found",
        failure_reason: "Conversation not found or archived.",
      });
    }

    const now = new Date().toISOString();

    const twilioMessage = await twilioClient.messages.create({
      from: salon.twilio_number,
      to: customer_number,
      body: finalMessage,
      statusCallback: getMessageStatusCallbackUrl(),
    });

    const { data: messageLog, error: messageLogError } = await supabase
      .from("message_logs")
      .insert({
        salon_id: salon.id,
        conversation_id: convo.id,
        direction: "outbound",
        from_number: salon.twilio_number,
        to_number: customer_number,
        body: finalMessage,
        created_at: now,
        twilio_message_sid: twilioMessage.sid,
        send_status: twilioMessage.status || "queued",
      })
      .select()
      .single();

    if (messageLogError) {
      console.error("Dashboard message log error:", messageLogError);
    }

    await supabase
      .from("conversations")
      .update({
        last_owner_reply_at: now,
        last_activity_at: now,
        last_message: finalMessage,
        last_message_direction: "outbound",
        last_message_send_status: twilioMessage.status || "queued",
        last_message_failure_reason: null,
        last_message_twilio_sid: twilioMessage.sid,
      })
      .eq("id", convo.id);

    return res.json({
      success: true,
      message: "Message sent successfully",
      message_log: messageLog || null,
    });
  } catch (err) {
    const errorDetails = getFriendlySendError(err);

    console.error("Dashboard send error:", {
      message: err?.message,
      code: err?.code,
      status: err?.status,
      moreInfo: err?.moreInfo,
    });

    return res.status(500).json({
      success: false,
      ...errorDetails,
    });
  }
});

app.post("/dashboard-start-conversation", async (req, res) => {
  // Request bodies are deliberately excluded from operational logs.

  const { salon_id, customer_number, message } = req.body;

  if (!salon_id || !customer_number || !message || !message.trim()) {
    return res.status(400).json({
      success: false,
      error: "Missing salon_id, customer_number, or message",
      failure_reason: "Missing salon ID, customer number, or message.",
    });
  }

  const normalizedCustomerNumber = normalizePhoneNumber(customer_number);
  const trimmedMessage = message.trim();
  const finalMessage = buildFinalSmsMessage(trimmedMessage);

  if (!/^\+[1-9]\d{7,14}$/.test(normalizedCustomerNumber)) {
    return res.status(400).json({
      success: false,
      error: "Invalid phone number",
      failure_reason:
        "Enter a valid phone number with area code, like 7605551234 or +17605551234.",
    });
  }

  try {
    const { data: salon, error: salonError } = await supabase
      .from("salons")
      .select("*")
      .eq("id", salon_id)
      .single();

    if (salonError || !salon || salon.active === false) {
      console.error("Start conversation salon lookup error:", salonError);
      return res.status(404).json({
        success: false,
        error: "Salon not found",
        failure_reason: "Salon not found.",
      });
    }

    const convo = await getOrCreateConversation(salon, normalizedCustomerNumber);

    if (!convo) {
      return res.status(500).json({
        success: false,
        error: "Could not create conversation",
        failure_reason: "Could not create or reopen the conversation.",
      });
    }

    const now = new Date().toISOString();

    const twilioMessage = await twilioClient.messages.create({
      from: salon.twilio_number,
      to: normalizedCustomerNumber,
      body: finalMessage,
      statusCallback: getMessageStatusCallbackUrl(),
    });

    const { data: messageLog, error: messageLogError } = await supabase
      .from("message_logs")
      .insert({
        salon_id: salon.id,
        conversation_id: convo.id,
        direction: "outbound",
        from_number: salon.twilio_number,
        to_number: normalizedCustomerNumber,
        body: finalMessage,
        created_at: now,
        twilio_message_sid: twilioMessage.sid,
        send_status: twilioMessage.status || "queued",
      })
      .select()
      .single();

    if (messageLogError) {
      console.error("Start conversation message log error:", messageLogError);
    }

    const { data: updatedConvo, error: updateError } = await supabase
      .from("conversations")
      .update({
        status: "open",
        last_owner_reply_at: now,
        last_activity_at: now,
        last_message: finalMessage,
        last_message_direction: "outbound",
        last_message_send_status: twilioMessage.status || "queued",
        last_message_failure_reason: null,
        last_message_twilio_sid: twilioMessage.sid,
      })
      .eq("id", convo.id)
      .select()
      .single();

    if (updateError) {
      console.error("Start conversation update error:", updateError);
    }

    return res.json({
      success: true,
      message: "Conversation started successfully.",
      message_log: messageLog || null,
      conversation: updatedConvo || {
        ...convo,
        status: "open",
        last_owner_reply_at: now,
        last_activity_at: now,
        last_message: finalMessage,
        last_message_direction: "outbound",
        last_message_send_status: twilioMessage.status || "queued",
        last_message_failure_reason: null,
        last_message_twilio_sid: twilioMessage.sid,
      },
    });
  } catch (err) {
    const errorDetails = getFriendlySendError(err);

    console.error("Dashboard start conversation error:", {
      message: err?.message,
      code: err?.code,
      status: err?.status,
      moreInfo: err?.moreInfo,
    });

    return res.status(500).json({
      success: false,
      ...errorDetails,
    });
  }
});

app.post("/sms-webhook", async (req, res) => {
  // Request bodies are deliberately excluded from operational logs.

  const from = req.body.From;
  const to = req.body.To;
  const body = (req.body.Body || "").trim();

  const numMedia = Number(req.body.NumMedia || 0);
  const mediaUrls = [];
  const mediaContentTypes = [];

  for (let i = 0; i < numMedia; i++) {
    if (req.body[`MediaUrl${i}`]) {
      mediaUrls.push(req.body[`MediaUrl${i}`]);
      mediaContentTypes.push(req.body[`MediaContentType${i}`] || "");
    }
  }

  const hasMedia = mediaUrls.length > 0;
  const displayBody = body || (hasMedia ? "[Image]" : "");
  const messageType = hasMedia ? "media" : "text";

  try {
    const { data: salon, error: salonError } = await supabase
      .from("salons")
      .select("*")
      .eq("twilio_number", to)
      .single();

    if (salonError || !salon || salon.active === false) {
      console.error("Salon lookup error:", salonError);
      return res.send("");
    }

    const owner = salon.owner_phone;

    // OWNER REPLY FLOW
    if (from === owner) {
      const match = body.match(/^@(\d{5})\s+([\s\S]+)/);

      if (!match) {
        await twilioClient.messages.create({
          from: to,
          to: owner,
          body: "Use: @12345 your reply",
        });

        return res.send("");
      }

      const code = match[1];
      const reply = match[2].trim();
      const finalReply = reply;

      if (!reply) {
        await twilioClient.messages.create({
          from: to,
          to: owner,
          body: "Your reply cannot be empty.",
        });

        return res.send("");
      }

      const now = new Date().toISOString();

      const { data: convo, error: convoError } = await supabase
        .from("conversations")
        .select("*")
        .eq("salon_id", salon.id)
        .eq("thread_code", code)
        .eq("status", "open")
        .single();

      if (convoError || !convo) {
        await twilioClient.messages.create({
          from: to,
          to: owner,
          body: "Invalid code",
        });

        return res.send("");
      }

      const twilioMessage = await twilioClient.messages.create({
        from: to,
        to: convo.customer_number,
        body: finalReply,
        statusCallback: getMessageStatusCallbackUrl(),
      });

      await supabase.from("message_logs").insert({
        salon_id: salon.id,
        conversation_id: convo.id,
        direction: "outbound",
        from_number: to,
        to_number: convo.customer_number,
        body: finalReply,
        created_at: now,
        twilio_message_sid: twilioMessage.sid,
        send_status: twilioMessage.status || "queued",
      });

      await supabase
        .from("conversations")
        .update({
          last_owner_reply_at: now,
          last_activity_at: now,
          last_message: finalReply,
          last_message_direction: "outbound",
          last_message_send_status: twilioMessage.status || "queued",
          last_message_failure_reason: null,
          last_message_twilio_sid: twilioMessage.sid,
        })
        .eq("id", convo.id);

      return res.send("");
    }

    // CUSTOMER INBOUND MESSAGE FLOW
    const now = new Date().toISOString();

    let { data: convo, error: convoLookupError } = await supabase
      .from("conversations")
      .select("*")
      .eq("salon_id", salon.id)
      .eq("customer_number", from)
      .order("last_activity_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (convoLookupError) {
      console.error("Conversation lookup error:", convoLookupError);
      return res.send("");
    }

    if (!convo) {
      const code = generateCode();

      const { data, error: insertError } = await supabase
        .from("conversations")
        .insert({
          salon_id: salon.id,
          customer_number: from,
          thread_code: code,
          status: "open",
          unread_count: 1,
          last_message: displayBody,
          last_message_direction: "inbound",
          last_message_send_status: null,
          last_message_failure_reason: null,
          last_message_twilio_sid: null,
          last_customer_message_at: now,
          last_activity_at: now,
        })
        .select()
        .single();

      if (insertError || !data) {
        console.error("Conversation insert error:", insertError);
        return res.send("");
      }

      convo = data;
    } else {
      const newUnreadCount = (convo.unread_count || 0) + 1;
      const wasArchived = convo.status === "closed";

      const { data: updatedConvo, error: updateError } = await supabase
        .from("conversations")
        .update({
          status: "open",
          unread_count: newUnreadCount,
          last_message: displayBody,
          last_message_direction: "inbound",
          last_message_send_status: null,
          last_message_failure_reason: null,
          last_message_twilio_sid: null,
          last_customer_message_at: now,
          last_activity_at: now,
          last_reopened_at: wasArchived ? now : convo.last_reopened_at,
        })
        .eq("id", convo.id)
        .select()
        .single();

      if (updateError) {
        console.error("Conversation unread update error:", updateError);
      } else {
        convo = updatedConvo;
      }
    }

    await supabase.from("message_logs").insert({
      salon_id: salon.id,
      conversation_id: convo.id,
      direction: "inbound",
      from_number: from,
      to_number: to,
      body: displayBody,
      media_urls: mediaUrls,
      media_content_types: mediaContentTypes,
      message_type: messageType,
      created_at: now,
    });

    if (salon.owner_sms_alerts_enabled !== false && owner) {
      await twilioClient.messages.create({
        from: to,
        to: owner,
        body:
          `[AUTO] ${salon.business_name} new message from ${from}\n` +
          `Reply: @${convo.thread_code} your message\n\n` +
          displayBody,
      });
    } else {
      console.log(
        `Owner SMS alert skipped for ${salon.business_name}. Alerts are disabled.`
      );
    }

    return res.send("");
  } catch (err) {
    console.error("Server error:", err);
    return res.send("");
  }
});

app.post("/voice-webhook", async (req, res) => {
  // Request bodies are deliberately excluded from operational logs.

  const from = req.body.From;
  const to = req.body.To;

  try {
    const { data: salon, error: salonError } = await supabase
      .from("salons")
      .select("*")
      .eq("twilio_number", to)
      .single();

    if (salonError || !salon || salon.active === false) {
      console.error("Voice salon lookup error:", salonError);
      return res.type("text/xml").send("<Response></Response>");
    }

    const VoiceResponse = twilio.twiml.VoiceResponse;
    const response = new VoiceResponse();

    const salonIsOpen = isSalonOpen(salon);

    const messageToSend = salonIsOpen
      ? salon.open_message ||
        "Hi! Sorry we missed your call. How can we help? Reply STOP to opt out."
      : salon.closed_message ||
        "Hi! Thanks for calling. We’re currently closed, but we’ll get back to you soon. Reply STOP to opt out.";

    const voiceMessage = salonIsOpen
      ? "Sorry we missed your call. We just sent you a text message."
      : "Thanks for calling. We're currently closed, but we just sent you a text.";

    await sendAndLogAutomatedMessage({
      salon,
      customerNumber: from,
      message: messageToSend,
    });

    response.say(voiceMessage);

    return res.type("text/xml").send(response.toString());
  } catch (err) {
    console.error("Voice webhook error:", err);
    return res.type("text/xml").send("<Response></Response>");
  }
});

app.post("/call-status", async (req, res) => {
  // Request bodies are deliberately excluded from operational logs.

  const from = req.query.from;
  const to = req.query.to;
  const dialStatus = req.body.DialCallStatus;

  try {
    if (!["no-answer", "busy", "failed", "canceled"].includes(dialStatus)) {
      console.log("Call was handled. No missed-call text sent.");
      return res.type("text/xml").send("<Response></Response>");
    }

    const { data: salon, error: salonError } = await supabase
      .from("salons")
      .select("*")
      .eq("twilio_number", to)
      .single();

    if (salonError || !salon || salon.active === false) {
      console.error("Call status salon lookup error:", salonError);
      return res.type("text/xml").send("<Response></Response>");
    }

    const salonIsOpen = isSalonOpen(salon);

    const missedCallMessage = salonIsOpen
      ? salon.open_message ||
        "Hi! Sorry we missed your call. How can we help? Reply STOP to opt out."
      : salon.closed_message ||
        "Hi! Thanks for calling. We’re currently closed, but we’ll get back to you soon. Reply STOP to opt out.";

    await sendAndLogAutomatedMessage({
      salon,
      customerNumber: from,
      message: missedCallMessage,
    });

    const VoiceResponse = twilio.twiml.VoiceResponse;
    const response = new VoiceResponse();

    const voiceMessage = salonIsOpen
      ? "Sorry we missed your call. We just sent you a text message."
      : "Thanks for calling. We're currently closed, but we just sent you a text.";

    response.say(voiceMessage);

    return res.type("text/xml").send(response.toString());
  } catch (err) {
    console.error("Call status error:", err);
    return res.type("text/xml").send("<Response></Response>");
  }
});

app.post("/message-status-webhook", async (req, res) => {
  // Request bodies are deliberately excluded from operational logs.

  const messageSid =
    req.body.MessageSid || req.body.SmsSid || req.body.SmsMessageSid;
  const messageStatus = req.body.MessageStatus || req.body.SmsStatus;
  const errorCode = req.body.ErrorCode || null;
  const errorMessage =
    req.body.ErrorMessage || req.body.MessageStatusMessage || null;

  if (!messageSid || !messageStatus) {
    return res.status(200).send("");
  }

  const normalizedStatus = String(messageStatus).toLowerCase();
  const failedStatuses = ["failed", "undelivered"];

  const updatePayload = {
    send_status: normalizedStatus,
    failure_code: failedStatuses.includes(normalizedStatus) ? errorCode : null,
    failure_reason: failedStatuses.includes(normalizedStatus)
      ? getFriendlyStatusFailure(errorCode, errorMessage)
      : null,
    error_message: failedStatuses.includes(normalizedStatus)
      ? errorMessage
      : null,
  };

  const { data: updatedMessages, error } = await supabase
    .from("message_logs")
    .update(updatePayload)
    .eq("twilio_message_sid", messageSid)
    .select("id, conversation_id, twilio_message_sid, direction");

  if (error) {
    console.error("Message status update error:", error);
  }

  const updatedMessage = Array.isArray(updatedMessages)
    ? updatedMessages[0]
    : null;

  if (updatedMessage?.conversation_id) {
    const { error: convoStatusError } = await supabase
      .from("conversations")
      .update({
        last_message_send_status: normalizedStatus,
        last_message_failure_reason: failedStatuses.includes(normalizedStatus)
          ? getFriendlyStatusFailure(errorCode, errorMessage)
          : null,
      })
      .eq("id", updatedMessage.conversation_id)
      .eq("last_message_twilio_sid", messageSid);

    if (convoStatusError) {
      console.error(
        "Conversation message status update error:",
        convoStatusError
      );
    }
  }

  return res.status(200).send("");
});

app.get("/media-proxy", async (req, res) => {
  try {
    const mediaUrl = req.query.url;

    if (!mediaUrl) {
      return res.status(400).send("Missing media URL");
    }

    let parsedUrl;

    try {
      parsedUrl = new URL(mediaUrl);
    } catch (error) {
      return res.status(400).send("Invalid media URL");
    }

    const allowedHosts = ["api.twilio.com", "mcs.us1.twilio.com"];

    if (!allowedHosts.includes(parsedUrl.hostname)) {
      return res.status(403).send("Media host not allowed");
    }

    const auth = Buffer.from(
      `${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`
    ).toString("base64");

    const mediaResponse = await fetch(mediaUrl, {
      headers: {
        Authorization: `Basic ${auth}`,
      },
    });

    if (!mediaResponse.ok) {
      console.error("MEDIA PROXY ERROR:", mediaResponse.status);
      return res.status(mediaResponse.status).send("Failed to load media");
    }

    const contentType =
      mediaResponse.headers.get("content-type") || "application/octet-stream";

    const arrayBuffer = await mediaResponse.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "private, max-age=3600");

    return res.send(buffer);
  } catch (error) {
    console.error("MEDIA PROXY SERVER ERROR:", error);
    return res.status(500).send("Media proxy error");
  }
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Server running on ${PORT}`);
});
