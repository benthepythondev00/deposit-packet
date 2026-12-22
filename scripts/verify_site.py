#!/usr/bin/env python3
"""Validate Deposit Packet static site files, SEO/AEO markers, schema, legal pages and assets."""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]

REQUIRED_FILES = [
    "CNAME",
    ".nojekyll",
    "index.html",
    "privacy.html",
    "terms.html",
    "styles.css",
    "engine.js",
    "app.js",
    "og.png",
    "favicon.svg",
    "favicon.ico",
    "robots.txt",
    "sitemap.xml",
    "llms.txt",
    "README.md",
    "LICENSE",
    "data/product.json",
    "data/state-rules.json",
    "data/sample-deduction-statement.csv",
    "data/sample-rent-payments.csv",
    "data/move-out-evidence-checklist.csv",
    "scripts/verify_site.py",
    "vendor/pdf.min.mjs",
    "vendor/pdf.worker.min.mjs",
    "vendor/pdf-lib.esm.min.js",
    "vendor/LICENSES.txt",
    "vendor/pdf-lib-LICENSE.txt",
]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--require-checkout", action="store_true")
    args = parser.parse_args()
    errors: list[str] = []

    for rel in REQUIRED_FILES:
        if not (REPO / rel).is_file():
            errors.append(f"missing required file: {rel}")
    if errors:
        for e in errors:
            print("ERROR:", e, file=sys.stderr)
        return 1

    product = json.loads((REPO / "data/product.json").read_text(encoding="utf-8"))
    cname = (REPO / "CNAME").read_text(encoding="utf-8").strip()
    if cname != product["domain"]:
        errors.append(f"CNAME mismatch: {cname!r} != {product['domain']!r}")
    if product.get("price_usd") != 39 or product.get("price_model") != "one-time":
        errors.append("product price must be $39 one-time")
    if not re.fullmatch(r"[0-9a-f]{64}", str(product.get("pass_code_sha256") or "")):
        errors.append("pass_code_sha256 must be a 64-char lowercase SHA-256 hex digest")
    checkout = str(product.get("checkout_url") or "")
    if args.require_checkout:
        if not re.match(r"^https://(buy|checkout)\.stripe\.com/", checkout):
            errors.append("published product.json must carry a live Stripe payment link in checkout_url")
    elif checkout and not re.match(r"^https://(buy|checkout)\.stripe\.com/", checkout):
        errors.append("checkout_url is not a Stripe URL")

    states = json.loads((REPO / "data/state-rules.json").read_text(encoding="utf-8"))
    if len(states.get("states") or []) != 51:
        errors.append(f"state-rules.json must include 51 jurisdictions, found {len(states.get('states') or [])}")
    for st in states.get("states") or []:
        for field in ("name", "postal", "cap", "deadline", "penalty", "interest", "statute", "small_claims"):
            if not st.get(field):
                errors.append(f"state rule {st.get('name') or st.get('postal')} missing {field}")
        if st.get("deadline_days") is not None and not isinstance(st.get("deadline_days"), int):
            errors.append(f"state rule {st.get('name')} has invalid deadline_days")

    html = (REPO / "index.html").read_text(encoding="utf-8")
    for marker in (
        product["canonical_url"],
        product["tracking"]["gtm_id"],
        product["capture"]["widget_url"],
        f'data-business="{product["capture"]["business"]}"',
        'rel="canonical"',
        'property="og:image"',
        'name="twitter:card"',
        'type="application/ld+json"',
        'id="builder"',
        'id="pricing"',
        'id="faq"',
    ):
        if marker not in html:
            errors.append(f"index.html missing marker: {marker}")
    if "benthepythondev00.github.io" in html:
        errors.append("index.html references retired github.io host")
    for dash in ("\u2014", "\u2013"):
        if dash in html:
            errors.append("index.html contains an em or en dash")

    m_title = re.search(r"<title>([^<]+)</title>", html)
    if not m_title:
        errors.append("missing <title>")
    elif not (30 <= len(m_title.group(1).strip()) <= 65):
        errors.append(f"title length {len(m_title.group(1).strip())} outside 30-65 chars")

    m_desc = re.search(r'<meta\s+name="description"\s+content="([^"]+)"', html)
    if not m_desc:
        errors.append("missing meta description")
    elif not (110 <= len(m_desc.group(1).strip()) <= 165):
        errors.append(f"meta description length {len(m_desc.group(1).strip())} outside 110-165 chars")

    if len(re.findall(r"<h1\b", html)) != 1:
        errors.append("expected exactly one <h1>")

    ld_blocks = re.findall(r'<script\s+type="application/ld\+json">\s*(.*?)\s*</script>', html, re.S)
    if not ld_blocks:
        errors.append("no JSON-LD block found")
    for idx, block in enumerate(ld_blocks):
        try:
            parsed = json.loads(block)
        except json.JSONDecodeError as exc:
            errors.append(f"invalid JSON-LD block {idx}: {exc}")
            continue
        if "@context" not in parsed:
            errors.append(f"JSON-LD block {idx} missing @context")
        graph = parsed.get("@graph", [parsed])
        types = {node.get("@type") for node in graph if isinstance(node, dict)}
        for banned in ("HowTo", "SpecialAnnouncement"):
            if banned in types:
                errors.append(f"deprecated schema type used: {banned}")
        if not ({"SoftwareApplication", "WebApplication"} & types):
            errors.append("JSON-LD missing SoftwareApplication/WebApplication node")
        if "Offer" not in types and not any(isinstance(n, dict) and n.get("offers") for n in graph):
            errors.append("JSON-LD missing Offer")
        if "FAQPage" not in types:
            errors.append("JSON-LD missing FAQPage node for answer engines")
        for node in graph:
            if not isinstance(node, dict) or node.get("@type") != "SoftwareApplication":
                continue
            offer = node.get("offers") or {}
            if str(offer.get("price")) != "39" or offer.get("priceCurrency") != "USD":
                errors.append("SoftwareApplication offer must be $39 USD")

    for tag in re.findall(r"<img\b[^>]*>", html):
        src_m = re.search(r'src="([^"]+)"', tag)
        if not src_m:
            errors.append(f"<img> missing src: {tag}")
            continue
        if "alt=" not in tag:
            errors.append(f"<img> missing alt: {src_m.group(1)}")
        if "width=" not in tag or "height=" not in tag:
            errors.append(f"<img> missing width/height: {src_m.group(1)}")
        src = src_m.group(1)
        if src.startswith("/") or src.startswith("./"):
            rel_img = src.lstrip("./")
            p_img = REPO / rel_img
            if not p_img.is_file():
                errors.append(f"<img> target missing on disk: {rel_img}")
            elif p_img.stat().st_size > 200_000:
                errors.append(f"<img> exceeds 200KB: {rel_img} ({p_img.stat().st_size} B)")

    robots = (REPO / "robots.txt").read_text(encoding="utf-8")
    for bot in ("Googlebot", "OAI-SearchBot", "Claude-SearchBot", "PerplexityBot", "Sitemap:"):
        if bot not in robots:
            errors.append(f"robots.txt missing {bot}")

    for page in ("privacy.html", "terms.html"):
        text = (REPO / page).read_text(encoding="utf-8")
        if "not legal advice" not in text.lower():
            errors.append(f"{page} missing self-help disclaimer")
        if "downloads@listingrail.com" not in text:
            errors.append(f"{page} missing support email")

    if errors:
        for e in errors:
            print("ERROR:", e, file=sys.stderr)
        return 1
    print(f"OK: {len(REQUIRED_FILES)} files, 51 state rules, JSON-LD valid, legal pages, images and SEO/AEO markers verified.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
