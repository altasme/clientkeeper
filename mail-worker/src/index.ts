// ClientKeeper mail worker -- a standalone Cloudflare Worker (not a Pages
// Function: Email Routing can only deliver to a Worker's email() handler,
// and Pages Functions have no cron). Shares its D1 database (binding DB)
// and private R2 bucket (binding MAIL_ATTACHMENTS) with the ClientKeeper
// Pages project.
//
// email()     -> @altasme/webmail-kit's own handler, unchanged (inbound
//                mail from Cloudflare Email Routing -> D1/R2).
// scheduled() -> @altasme/webmail-kit's own handler, unchanged (outbound
//                retries, stuck-send reaping, Trash purge), PLUS the IMAP
//                inbound poll sync for Purelymail-hosted client mailboxes
//                (imapPollSync.ts, CLAUDE.md §39). It replaced the Z.com
//                poll sync (§35), which never ran: Z.com had no adapter.
//
// This is the package's documented extension pattern: custom behavior goes
// in a custom entry here, composed on top of the package, never as an edit
// to the package.

import kitWorker from "@altasme/webmail-kit/worker";
import { fetchNewImapMessages } from "@altasme/webmail-kit/imapTransport";
import { runImapPollSync, type ImapPollEnv } from "./imapPollSync";

export default {
  async email(message: ForwardableEmailMessage, env: ImapPollEnv): Promise<void> {
    await kitWorker.email(message, env);
  },

  async scheduled(controller: ScheduledController, env: ImapPollEnv, ctx: ExecutionContext): Promise<void> {
    await kitWorker.scheduled(controller, env, ctx);
    ctx.waitUntil(
      runImapPollSync(env, fetchNewImapMessages).then(
        (r) => {
          if (r.mailboxes.length) console.log("imap poll sync", JSON.stringify(r.mailboxes));
        },
        (err) => console.error("imap poll sync failed", err instanceof Error ? err.message : err)
      )
    );
  },
} satisfies ExportedHandler<ImapPollEnv>;
