# Set up transactional email with SendLayer

TellerKlar can send email through an SMTP provider of your choice. [SendLayer](https://sendlayer.com/?utm_source=tellerklar&utm_campaign=opensource-sponsorship) is an optional provider and an TellerKlar sponsor; it supports transactional email through SMTP. Each self-hosted installation needs its own provider account and credentials. The sponsorship for the TellerKlar project does not include accounts or sending allowances for other installations.

## Connect your sending domain

1. Create or sign in to your SendLayer account and [authorize a domain you control](https://sendlayer.com/docs/authorizing-your-domain/?utm_source=tellerklar&utm_campaign=opensource-sponsorship).
2. Add the DNS records shown in your SendLayer dashboard at your DNS provider. Verify them in SendLayer; DNS changes can take time. Use the example sender address shown in the dashboard for your authorized domain.
3. In SendLayer, open **Settings → SMTP Credentials**. Copy the username and password. Its SMTP host is `smtp.sendlayer.net` and its port is `587`; see [SendLayer's SMTP instructions](https://sendlayer.com/docs/connecting-your-site-with-smtp/?utm_source=tellerklar&utm_campaign=opensource-sponsorship).

## Configure TellerKlar

Set these variables in the **backend process environment**, replacing placeholders with your own values:

```dotenv
SMTP_URL=smtp://ENCODED_USERNAME:ENCODED_PASSWORD@smtp.sendlayer.net:587
SMTP_FROM="Restaurant Name <hello@sl.example.com>"
```

Percent-encode special characters in the SMTP username and password when placing them in a URL. Keep the credentials private and out of source control. The example sender is illustrative; use the sender address shown for your authorized domain. Port 587 uses STARTTLS.

For a local backend, add the values to `apps/backend/.env` and restart the backend. **Docker Compose:** the standard compose file does not currently pass these variables to the backend automatically. Add them to the backend service environment using a private Compose override or your deployment's secret mechanism, and recreate the backend container. For example, in a private `compose.email.yml`:

```yaml
services:
  backend:
    environment:
      SMTP_URL: ${SMTP_URL:?Set SMTP_URL}
      SMTP_FROM: ${SMTP_FROM:?Set SMTP_FROM}
```

Provide those variables securely in the shell or a protected environment file, then run `docker compose -f docker-compose.yml -f compose.email.yml up -d --no-deps --force-recreate backend`. Adapt the command to your deployment. Do not publish the override or environment file with real secrets.

## Check delivery

Send a small test to an address you control using an available TellerKlar email function, and check the provider's delivery logs and the inbox. Scheduled reports are configured under **Reports**. If delivery fails, check domain verification, the sender address, SMTP credentials, network access to port 587, and backend logs without exposing secrets.

SendLayer's [acceptable-use policy](https://sendlayer.com/aup/?utm_source=tellerklar&utm_campaign=opensource-sponsorship) prohibits bulk marketing, newsletters and promotional email. Use a provider that permits your intended use for campaigns, and follow applicable consent and unsubscribe requirements. Check provider limits and current pricing before choosing a plan.
