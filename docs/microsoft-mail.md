# Microsoft mail (Outlook, Hotmail, Live, Microsoft 365)

DS Bot can add an Outlook.com, Hotmail, Live, or Microsoft 365 work/school mailbox to the Mailbox connector. You sign in with Microsoft in the browser; DS Bot then reads, searches, drafts, sends, and updates mail through Microsoft Graph with the same tools and confirmation cards as any other mailbox. No password is entered or stored.

## One-time app setup

DS Bot talks to Microsoft through one public app registration that you own. The site does not ship a shared app, so each installation needs its own free registration. You can do the whole setup from the mailbox form.

1. Open **Settings → Connectors → Mailbox**, choose **Outlook** (or type a Hotmail, Outlook, Live, or MSN address), and press **Set up Microsoft access**.
2. In the [Microsoft Entra admin center](https://entra.microsoft.com), go to **App registrations** → **New registration**.
3. Name it **DS Bot Mail** and choose **Accounts in any organizational directory and personal Microsoft accounts** if you need work/school mailboxes too (or **Personal Microsoft accounts only** for personal mailboxes).
4. Under **Redirect URI**, choose **Mobile and desktop applications** and enter `http://localhost`. Do not use the Web platform. Microsoft matches the dynamic loopback port for `localhost`, and DS Bot answers on `http://localhost:<port>/callback`.
5. Copy the **Application (client) ID** from the app's Overview page, paste it into **Application (client) ID** in the guided setup, and press **Save Client ID**.
6. Press **Sign in with Microsoft** and finish in the browser. No restart is needed: the ID is saved in DS Bot's Secrets vault and the host reads it immediately.

Do not create or paste a client secret: this is a public/native app using PKCE, and Microsoft rejects secret-based token requests from such registrations (`AADSTS700025`). DS Bot sends only the client ID. The Client ID is the public app identifier, not your mailbox password.

The saved value lives in the Secrets vault under `DS_BOT_MICROSOFT_OAUTH_CLIENT_ID` with host-only access (not `state.json` or the repository). Setting `DS_BOT_MICROSOFT_OAUTH_CLIENT_ID` in the process environment also works and takes precedence over the vault value. The **Outlook** tab and **Sign in with Microsoft** button are always shown, even without a configured ID. When no Client ID is configured, the form shows the guided setup panel, and pressing **Sign in with Microsoft** opens `https://entra.microsoft.com` to register the app instead of starting OAuth; Google's sign-in button appears only when the host has Google configured.

## Sign in

Open **Settings → Connectors → Mailbox**, choose **Outlook** (or type a Hotmail, Outlook, Live, or MSN address), enter the address, and press **Sign in with Microsoft**. Outlook has no password field or Add button; use **Other** with an IMAP app password only for a mailbox that cannot use Microsoft sign-in. Finish signing in in the browser window; the account is added under the address Microsoft actually signed in with (from Graph `/me`), and its access and refresh tokens go into the Secrets vault like a Gmail account. The loopback callback checks the exact `state` before accepting a code, and discovery metadata must point at Microsoft's own authorization and token origins.

The app needs the delegated scopes `offline_access openid email profile User.Read Mail.ReadWrite Mail.Send`. Work or school tenants may require an administrator to grant consent the first time; personal Microsoft accounts do not.

## What is not included

Calendar, contacts, Teams, shared mailboxes, and large-attachment upload sessions (raw messages are limited to 3 MiB (3,145,728 bytes)) are out of scope. A tenant that restricts app registrations or consent cannot use this provider; use IMAP with an app password there instead.

## When sign-in stops working

If the refresh token stops working, the account shows **Sign in again**. Remove and re-add the account, or sign in again, to replace its tokens.
