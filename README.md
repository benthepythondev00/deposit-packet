# Deposit Packet

Live site: https://depositpacket.heldandtold.com/

Browser-local tenant security-deposit dispute evidence organizer operated by HeldAndTold.

## Highlights
- **Zero-upload local architecture:** itemized deduction statements, move-in and move-out photos, invoices and rent payment records are parsed strictly inside the browser with the File API, Web Crypto, PDF.js and pdf-lib. No file leaves the device.
- **Deduction challenge table:** classifies each line as normal wear, damage, cleaning, unpaid rent or undocumented, lets the user accept or dispute each line, and calculates total, disputed and accepted amounts.
- **State reference:** 50 states plus Washington D.C. with compiled return deadline, deposit cap, penalty, interest and statute citation (checked 2026-12-22; verify current law).
- **Review queue and packet:** flags missing receipts, missing move-in photos, duplicate lines and late itemization; exports a watermarked preview PDF free and a full exhibit-indexed PDF packet with EX-001 numbering and SHA-256 manifest under the $39 one-time Evidence Packet Pass.
- **Validation funnel:** GTM events (`demo_loaded`, `real_file_imported`, `review_queue_resolved`, `pricing_view`, `checkout_clicked`, `packet_exported`), first-touch attribution and universal GDPR capture widget (`deposit-packet`).

## Local checks
```bash
node --test tests/engine.test.cjs
python3 repo/scripts/verify_site.py
node e2e/qa_browser.cjs
python3 publish.py --dry-run
```

## Deploy
`python3 publish.py --publish` creates or updates the public GitHub Pages repo `benthepythondev00/deposit-packet` with the Stripe $39 payment link and Cloudflare CNAME `depositpacket.heldandtold.com -> benthepythondev00.github.io`, then verifies every live asset.
