# Custom SMTP Setup for Supabase Auth

Supabase's built-in auth email sender is limited to roughly **2 emails per hour** and delivers only to members of the Supabase organization. New users signing up with ordinary email addresses (or requesting password resets) will fail or never receive mail until custom SMTP is configured.

## Checklist

1. **Choose a transactional email provider**
   - Pick a provider with SMTP credentials, such as **Resend**, **Postmark**, or **Amazon SES**.

2. **Verify your sending domain**
   - Add the domain you will send from (for example, `mail.yourdomain.com`) in your chosen provider.
   - Publish the provider's required **SPF** and **DKIM** DNS records (and DMARC if recommended) and wait until verification succeeds.

3. **Configure SMTP in Supabase Dashboard**
   - Open the Supabase Dashboard for this project and navigate to **Authentication → SMTP Settings** (under Notifications / Email).
   - Enable **Custom SMTP** and fill in:
     - **Sender email**: verified address on your sending domain (e.g., `noreply@mail.yourdomain.com`)
     - **Sender name**: `Fitness Activity Coach`
     - **Host**: provider SMTP host (e.g., `smtp.resend.com`, `smtp.postmarkapp.com`, or your SES regional SMTP endpoint)
     - **Port**: `465` (TLS) or `587` (STARTTLS), per your provider
     - **Username**: provider SMTP username
     - **Password**: provider SMTP password / API key (keep secrets in the Supabase Dashboard only — never commit them to this repo)
     - **Minimum interval per user**: set as needed (default 60 s)

4. **Raise the Auth email rate limit**
   - In **Authentication → Rate Limits**, raise the email sending limit from the built-in 2/hour cap to a level appropriate for your expected signups and password resets (and within your provider's plan quota).

5. **Preserve redirect and URL settings**
   - Keep **Site URL** (`site_url`) set to:
     `https://fitness-coach-xi-nine.vercel.app/`
   - Keep the existing **Redirect URLs** (`uri_allow_list`) intact, including:
     - `https://fitness-coach-xi-nine.vercel.app/**`
     - `https://tilleyjason-commits.github.io/fitness-activity-coach/**`
     - `http://localhost:5173/**`

6. **Email templates: send a code, never a link**
   - Company mail scanners open every link in an email. A scanner confirmed an account seconds after sign-up, before its owner had read the email, and it uses up password-reset links the same way. So the app asks for an 8-digit code, and the emails must not contain `{{ .ConfirmationURL }}`.
   - Deploy the app version that asks for a code **first**. Older versions have no field to enter it.
   - In **Authentication → Emails**, set **Confirm signup** (subject `Your Fitness Activity Coach code`):

     ```html
     <h2>Confirm your email address</h2>
     <p>Enter this code in Fitness Activity Coach to finish signing up:</p>
     <p style="font-size:28px;letter-spacing:4px"><strong>{{ .Token }}</strong></p>
     <p>It works for one hour. If you didn't sign up, you can ignore this email.</p>
     ```

   - And **Reset password** (subject `Your password reset code`):

     ```html
     <h2>Reset your password</h2>
     <p>Enter this code in Fitness Activity Coach to choose a new password:</p>
     <p style="font-size:28px;letter-spacing:4px"><strong>{{ .Token }}</strong></p>
     <p>There is no link in this email. Go back to the page where you asked for the code and enter it there.</p>
     <p>It works for one hour. If you didn't ask for this, you can ignore this email.</p>
     ```

   - Keep the code length (`mailer_otp_length`) at **8** and the expiry (`mailer_otp_exp`) at **3600** seconds. `src/pages/Login.tsx` accepts exactly 8 digits.

7. **Verify end-to-end delivery**
   - Sign up using a real email address that is **not** a member of the Supabase organization.
   - Confirm the code arrives promptly (not in spam) and that entering it opens the setup page.
   - Choose **Forgot your password?** and verify that the code opens the new-password form.
   - Delete the test account in **More → Your data → Delete account** when finished.
