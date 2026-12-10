# CRM redesign + Assistant — what changed and how to turn it on

Branch: `redesign-dark`. Nothing here is live until it's merged into `main`.

## What changed

**Look**
- New dark theme that's easier on the eyes: deep slate background, soft steel-blue for actions, brass for money and wins.
- IBM Plex Sans with even-width numbers, so dollar columns line up.
- Labels in normal sentence case instead of all caps.
- A brass bar marks the page you're on.
- Printing (weekly report) still comes out on white paper.

**Removed**
- Individuals (the solar-system page and profile popups)
- Pool Room
- Buyer Criteria

Their database tables were left alone, so nothing was deleted. They just aren't shown anymore.

**Cleaned up**
- Backup, restore, practice data and "delete all data" moved out of the sidebar into a new **Settings** page.
- "Delete all data" now makes you type DELETE before it runs.
- New **Assistant** tab (see below). The email composer has a "Write it with the Assistant" button.

**Security fix (important)**
- Before: the site let anyone on the internet create an account, and every signed-in account could read the whole team's data.
- `schema_v14.sql` limits all data to `@naipfefferle.com` accounts, plus anyone listed in `team_allowlist`.
- The sign-up screen now rejects other email domains too.

## The Assistant

Five agents work in your own Outlook and the CRM:

| Agent | What it does |
|---|---|
| Daily briefing | Calendar + unread mail + CRM follow-ups → a plan for the day |
| Email writer | Writes emails and replies using CRM details. Saves them to Outlook Drafts. |
| Email blast | Builds a list from the CRM and sends one personal email per person. Up to 50 per blast, with an opt-out line and the office address on each. |
| Calendar | Finds open time, schedules, reschedules and sends invites |
| Inbox cleanup | Flags what needs a reply, drafts responses, files newsletters and listing alerts |

**Safety rules built in**
- Anything that sends email, schedules or changes a meeting, or moves mail shows an approval card first. Nothing happens until you click Approve.
- Reading, searching, drafting, flagging and to-dos happen without asking.
- Nothing is ever permanently deleted.
- Every action goes into the `assistant_log` table. Emails and meetings with CRM contacts also show up in their activity history.
- Each person connects their own Outlook. Nobody can act in someone else's mailbox.

## Turning it on (one-time, about 30 minutes)

1. **Run the database update.**
   - In Supabase (project `akfdtbfbjzwlginrwrad`), go to SQL Editor and run `schema_v14.sql`.
   - To let in someone without an NAI email, add them with: `insert into team_allowlist(email) values ('name@example.com');`
2. **Turn off open sign-ups.** In Supabase, go to Authentication → Sign In / Providers and turn off "Allow new users to sign up". Invite teammates from Authentication → Users instead.
3. **Add the AI key.**
   - In Supabase, go to Edge Functions → Secrets and add `ANTHROPIC_API_KEY`. The key comes from console.anthropic.com and is billed per use.
   - Then deploy the function: `supabase functions deploy assistant`, or paste `supabase/functions/assistant/index.ts` into a new function named `assistant` in the dashboard.
4. **Register the Microsoft app.** NAI's Microsoft 365 admin (IT) may need to do this step or approve it.
   - Go to entra.microsoft.com → App registrations → New registration. Name it "NAI CRM Assistant", single tenant.
   - Under Authentication, add a platform of type **Single-page application** with redirect URI `https://josiahbarwick.github.io/cre-crm/redirect.html`.
   - Under API permissions → Microsoft Graph → Delegated, add: User.Read, Mail.ReadWrite, Mail.Send, Calendars.ReadWrite. Then have an admin click "Grant admin consent".
   - Copy the Application (client) ID and the Directory (tenant) ID into CRM → Settings → Assistant connections.
5. **Add the office mailing address** in the same Settings panel. Email blasts won't send without it.
6. Each person goes to the Assistant tab and clicks **Connect Outlook**.

## Ideas for later
- Scheduled morning briefing emailed to each broker at 7am
- Reply tracking: flag contacts who haven't answered in 5 days
- Turn listing alerts in the inbox into Lead Finder entries automatically
