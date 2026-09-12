# Hardware / kiosk investigation (repo inventory)

Status: Read-only inventory of `github.com/vishwanath021/Tokensystem` as of 2026-09-12  
Audience: Vishwanath — use next to WhatsApp / vendor findings  
Repo state: one branch (`cursor/phase-0-architecture-docs`), one commit, **documentation only**. No application code, no images, no BOMs, no schematics.

**Bottom line:** this repo is not a kiosk hardware design pack. It is a Phase 0 **software platform** design that *assumes* cheap, already-owned restaurant devices. Physical build details (Raspberry Pi / SBC, enclosure, power, NFC, barcode scanners, SKUs, cabling) are **absent**. The intended kiosk is a locked-down Android tablet in a browser/WebView, not a purpose-built kiosk.

---

## 0. What exists in the repo

| Kind | Present? | Notes |
|---|---|---|
| README / product docs | Yes | `README.md`, `docs/product-requirements.md` |
| Architecture notes | Yes | Modular monolith, devices, print, realtime, offline, security |
| ADRs | Yes | 17 ADRs; none is a hardware BOM or enclosure ADR |
| Device / printer data model | Yes (designed, not implemented) | `docs/database-design.md` |
| Images / photos / CAD | **No** | Zero `png/jpg/svg/pdf/dxf` |
| BOM / vendor SKUs / costs beyond a band | **No** | Only “₹5,000–₹8,000 tablet” and “do not spend ₹60,000+ per kiosk” |
| Schematics / wiring / GPIO | **No** | |
| Raspberry Pi / SBC mentions | **No** | String search: zero |
| NFC / RFID | **No** | |
| Barcode *scanners* | **No** | QR is printed/scanned by **customer phones**, not a kiosk imager |
| Enclosure / stand / kiosk cabinet | **No** | |
| Power / UPS / PoE design | **No** | “Printer powered off” is a software failure mode only |
| Implementation / firmware / printer agent code | **No** | Roadmap Phase 1+ not started |
| Issues / other branches / releases | **No** | Single branch, no issues, no tags |

Git: commit `3288818` — “Document Phase 0 architecture for the self-ordering token platform.” (2026-08-30). Owner’s other public repos (`Telecom_churn_case_study`, `-Lead_Scoring_Case_Study`) are unrelated.

---

## 1. Inventory by hardware topic

### 1.1 Displays (kiosk tablet + token TV + KDS)

| File | What it says |
|---|---|
| `README.md` | Android tablet for self-order; TV/monitor for ready tokens |
| `docs/product-requirements.md` §11 | Tablet = kiosk (₹5k–8k); TV/monitor = token display (existing); optional speaker via USB/HDMI TV audio |
| `docs/architecture.md` | `apps/kiosk`, `apps/kitchen`, `apps/token-display` are thin React clients |
| `docs/kitchen-architecture.md` | KDS on “cheap tablets/TVs”; station filter in `device.config.stationIds` |
| `docs/token-design.md` §6 | TV shows short `token_number` for READY; must not keep yesterday’s number |
| `docs/realtime-architecture.md` | Topic `location:{id}:token-display`; voice is **client-side** Web Speech / recorded audio |
| `docs/database-design.md` §4.7 | Device types include `KIOSK`, `KITCHEN_DISPLAY`, `TOKEN_DISPLAY` |

No screen sizes, brightness, outdoor/indoor, portrait vs landscape SKU, anti-glare, or HDMI-stick vs Android-TV box.

### 1.2 Printers

| File | What it says |
|---|---|
| `docs/product-requirements.md` | Low-cost ESC/POS, USB / Bluetooth / LAN |
| `docs/printing-architecture.md` | **Primary:** local agent on restaurant LAN. Cloud API cannot open a Bluetooth printer “under the dosa counter.” |
| `docs/adr/0012-print-queue-decoupling.md` | Thermal printers fail constantly; confirm must not depend on I/O |
| `docs/database-design.md` §4.30–4.31 | `printers` + `print_jobs`; adapters `ESC_POS_LAN`, `ESC_POS_USB`, `BLUETOOTH`, `LOCAL_AGENT`, `MOCK` |
| `docs/adr/0010-monorepo-layout.md` | `apps/printer-agent` may appear later |
| `docs/deployment-architecture.md` | Agents run on restaurant LAN, not in Docker Compose |

No printer model (TVS, Epson, Rongta, etc.), paper width (58/80 mm), cutter, cash-drawer kick, or driver notes.

### 1.3 Raspberry Pi / SBC / purpose-built kiosk

**Not mentioned anywhere.** The product explicitly **rejects** purpose-built kiosk hardware:

> No dependency on purpose-built kiosk hardware.  
> — `docs/product-requirements.md` §11

> This is not … Expensive self-service kiosk hardware  
> — `README.md`

> Hardware: ₹5k–8k tablets, existing PCs/TVs, cheap ESC/POS printers, customer phones. Not ₹60k kiosks.  
> — `PHASE-0-ARCHITECTURE-REVIEW.md`

If WhatsApp threads discuss a Pi-based kiosk, that is **outside this repo** and would be a new design track.

### 1.4 Tablets / phones / PCs

- **Kiosk:** cheap Android tablet, likely Chrome / WebView, device-HMAC paired.
- **Customer phone:** scan a **location QR** (signed capability), same ordering UI as kiosk (`channel=CUSTOMER_MOBILE`).
- **Cashier / admin / kitchen:** “PC / browser” or another cheap tablet; staff login or device auth.
- Security assumes **Android Keystore** for the device signing key and treats kiosk XSS as device compromise (`docs/security.md`).

No OEM (Lenovo, Samsung, generic), Android version, kiosk-lock (MDM / Lock Task Mode), stylus, or mounting.

### 1.5 Barcode / QR

QR appears as **software**, not as a kiosk imager:

1. **Location QR** — laminated sticker; signed payload (`locationId`, `kid`, signature) exchanged for a short-lived ordering session (`docs/security.md` §5, ADR 0015).
2. **Dynamic UPI QR** — PSP session on the kiosk/phone pay screen (`docs/payment-architecture.md`).
3. **Static shop PhonePe/GPay/Paytm QR** — **cannot** auto-map to orders in V1.

No 1D barcode, no USB HID scanner, no camera-scan-on-kiosk requirement.

### 1.6 NFC

**Absent.** Payments are UPI (provider) or cash (cashier). No tap-to-pay, no staff NFC badge.

### 1.7 Enclosures / furniture

**Absent.** Implied: tablet on a counter, TV on a wall, printer under/near the counter. No stand, vandal-proof housing, cable management, or IP rating.

### 1.8 Networking

| File | What it says |
|---|---|
| `docs/deployment-architecture.md` §9 | Tablets: outbound HTTPS to API. LAN printers need the agent. Token TVs are browsers. No public IP required. |
| `docs/offline-strategy.md` | Design for flaky shop Wi-Fi; V1 is degraded-online, not offline POS. Paper token pad during blackout. |
| `docs/realtime-architecture.md` | WebSockets; server ping 20s; `devices.last_seen_at` |

No SSID plan, VLAN, 4G failover, Ethernet vs Wi-Fi preference, or firewall ports beyond “outbound HTTPS + optional LAN print.”

### 1.9 Power

**Absent** as a design. Only operational: a powered-off printer must not un-confirm a paid order.

### 1.10 Code comments

There is **no application source**. TypeScript snippets in docs are labeled `DOCUMENTATION SKETCH — not application source` (print adapter, notification port).

---

## 2. Intended hardware architecture (plain language)

Think of a **shop floor of browsers**, not a custom computer in a metal box.

```text
                    Restaurant LAN / Wi-Fi
    ┌──────────────┬──────────────┬──────────────┬──────────────┐
    │ Android      │ Customer     │ Cashier PC   │ Kitchen      │
    │ tablet       │ phone        │ / tablet     │ tablet or TV │
    │ (kiosk)      │ (QR order)   │              │ (KDS)        │
    └──────┬───────┴──────┬───────┴──────┬───────┴──────┬───────┘
           │ HTTPS/WSS    │              │              │
           └──────────────┴──────────────┴──────────────┘
                              │
                    Cloud VM + managed Postgres
                    (Caddy/Nginx → Fastify API)
                              │
           ┌──────────────────┼──────────────────┐
           │                  │                  │
    Token TV (browser)   Printer agent     Optional speaker
    ready-token board    on LAN claims     on the TV
                         print_jobs →
                         ESC/POS USB /
                         BT / LAN printer
```

### Component roles and software

| Physical thing | Role | Software that *would* run (not built yet) |
|---|---|---|
| Android tablet | Walk-up self-order | `apps/kiosk` (React/Vite). Device HMAC. Cart → place → UPI QR or “pay at counter” → show token. `orderAccessToken` in sessionStorage. Menu cache in IndexedDB / WebView analog. |
| Customer phone | Same loop without the tablet | Same kiosk frontend, `CUSTOMER_MOBILE`, after scanning signed location QR. |
| Cashier PC/tablet | Cash confirm, search, reprint, exceptions | `apps/cashier`. Staff login (`org slug + email + password`). |
| Kitchen tablet/TV | Station tickets | `apps/kitchen`. Device auth; mutates **tasks**, not order enums. |
| Existing TV/monitor | Shout tokens | `apps/token-display`. Read-only. Optional local voice (`voiceAnnouncementEnabled`, `voice_locale` default `en-IN`). |
| ESC/POS thermal printer | Receipt + KOT | **Not** talked to by the cloud API over Bluetooth. A **printer agent** (browser or small Android/Windows app; later maybe `apps/printer-agent`) claims jobs and speaks ESC/POS. |
| Optional speaker | “Token 57 ready” | TV/tablet audio; Web Speech API or recorded clips. No extra backend module. |
| Cloud VM | System of record | `apps/api` Fastify modular monolith + worker (outbox, payment reconciliation). PostgreSQL + RLS. |
| Admin laptop | Menu, devices, pair codes | `apps/admin`. |

### How they connect

1. **All UIs** open outbound HTTPS (and WebSocket) to the hosted API. The shop does not need a public inbound IP.
2. **Devices** are first-class rows (`KIOSK`, `KITCHEN_DISPLAY`, `TOKEN_DISPLAY`, `CASHIER`, `PRINTER_AGENT`, `ADMIN`). Manager creates a 10-minute pairing code; device stores a signing key (Android Keystore); every request is HMAC-signed.
3. **One location clock** for tokens. Many tablets must not issue colliding numbers — allocation is server-side inside `finalizeCapturedPayment`.
4. **Printers** are mapped per location (`RECEIPT` / `KOT` / `BOTH`). Jobs are inserted in the same DB transaction as payment confirm; **physical print happens after commit**. Printer offline ≠ unpaid / unconfirmed.
5. **Location capabilities** turn hardware facts into flags (`receiptPrintingEnabled`, `kitchenPrintingEnabled`, `tokenDisplayEnabled`, `voiceAnnouncementEnabled`, …) rather than env vars or LaunchDarkly (`docs/adr/0011-location-capabilities.md`).

### Explicit non-goals on the floor

- No ₹60k+ self-service kiosk appliance.
- No local PostgreSQL on each tablet.
- No peer-to-peer tablet consensus.
- No offline UPI capture or offline token issue (paper pad during blackout).
- Cloud-only print as the *only* path is rejected; local agent is primary.

---

## 3. Completeness / maturity

| Layer | Maturity | Evidence |
|---|---|---|
| Product constraint (“use cheap existing kit”) | **Researched at product level** | Cost band, “they already have tablet + TV + printer + UPI”, reject ₹60k kiosks. No vendor bake-off. |
| Device software model (types, pairing, HMAC, heartbeat) | **Designed, not implemented** | Schema + security + Phase 1 roadmap. No code, no pairing UX. |
| Print architecture (queue, agent, ESC/POS classes) | **Designed, not implemented** | Strongest hardware-adjacent design. Phase 6 on the roadmap. No agent binary, no tested printer. |
| Realtime / TV board / voice | **Designed, not implemented** | Topics, snapshots, Web Speech. Phase 5. |
| Offline / shop Wi-Fi | **Designed (degraded-online)** | Honest about paper fallback. Not a hardware redundancy plan. |
| Physical kiosk (Pi, enclosure, power, NFC, scanner, MDM, stand) | **Not investigated in-repo** | Zero files. Treat WhatsApp / field notes as the only source until a hardware ADR exists. |
| Implementation | **None** | README: “No application functionality has been implemented.” |

**Verdict:** hardware investigation in *this* repo is **software-shaped speculation backed by restaurant-ops constraints**, not a build-ready kiosk design. Print + device-auth are the mature parts; metal, power, and SBC choice have not been started.

---

## 4. Open questions / missing pieces for a real kiosk build

Use this as a checklist against WhatsApp findings.

### Physical / procurement

1. **Compute:** Stay with Android tablet (repo default) or add Raspberry Pi / Windows mini-PC / Android TV box? Repo never decided because it assumed tablet-only.
2. **Tablet SKU:** size, RAM, Android version, certified models, kiosk lock (Lock Task / MDM / Fully Kiosk / Chrome kiosk).
3. **Mount / enclosure:** counter stand, wall arm, open tablet, or vandal-resistant housing? Cable theft?
4. **Printer SKU:** 58 vs 80 mm, USB vs LAN vs Bluetooth, auto-cutter, which agent OS can drive it.
5. **Where the agent runs:** kiosk tablet vs cashier PC vs a dedicated Pi. Docs allow all three; Phase 0 review even asks this (`PHASE-0-ARCHITECTURE-REVIEW.md` Q8).
6. **Power:** shared strip, UPS for tablet+printer+TV, printer brownouts at rush.
7. **Network:** shop Wi-Fi only vs Ethernet for printer/TV; 4G backup; captive portal / hotel Wi-Fi.
8. **Audio:** TV speakers vs USB speaker vs none; noise of a tiffin line vs Web Speech quality.
9. **NFC / scanner:** not in V1; only add if WhatsApp requires loyalty cards or employee badges.
10. **Accessibility / hygiene:** screen height, sunlight, grease, gloves, timeout to idle attract screen.

### Software-on-device (designed but unbuilt)

11. Kiosk lockdown + auto-relaunch after crash/reboot.
12. Pairing UX and Keystore storage on cheap Androids (review already flags WebView secret risk).
13. Printer agent: browser print vs native Android/Windows service; ESC/POS dialect testing.
14. Always-print vs print-on-button (`PHASE-0-ARCHITECTURE-REVIEW.md` Q2).
15. Image/menu cache size on a 2 GB tablet.
16. Clock skew: HMAC rejects `|now - ts| > 60s` — cheap tablets with wrong time will fail pairing/API.
17. Stolen-tablet runbook (revoke + rotate) as an ops procedure, not just a table in `security.md`.

### Out of repo but needed for a pilot shop

18. First-location BOM with live India prices (tablet + stand + 80 mm printer + TV mount + UPS).
19. Cabling diagram (power + Ethernet + USB).
20. Acceptance test: pair four devices, print receipt+KOT, TV voice, kill Wi-Fi mid-UPI.

---

## 5. Key excerpts (quoted)

### Product hardware table

`docs/product-requirements.md` §11:

> | Device | Role | Typical cost posture |
> | Android tablet | Kiosk | ₹5,000–₹8,000 |
> | Customer phone | Mobile ordering | Customer-owned |
> | PC / browser | Admin, cashier, kitchen | Existing |
> | TV / monitor | Token display | Existing |
> | ESC/POS thermal printer | Receipt / KOT | Low-cost USB/Bluetooth/LAN |
> | Optional speaker | Token announcement | Cheap USB/HDMI TV audio |
>
> No dependency on purpose-built kiosk hardware.

### Runtime pieces

`docs/architecture.md` §3:

> | `apps/kiosk` | Tablet UI. Device-authenticated. Uses `orderAccessToken` for the open ticket. No pricing/token/payment authority. |
> | `apps/token-display` | Read-only ready-token board. Device-authenticated. |
> | Printer agent | On-LAN device that **claims** `print_jobs` and talks ESC/POS. |

### Why a local print agent

`docs/printing-architecture.md` §4:

> Cloud API cannot open a Bluetooth printer under the dosa counter. Therefore the **printer agent device** is first-class (`devices.type = PRINTER_AGENT` or a kiosk/cashier that also claims jobs).

### Restaurant network

`docs/deployment-architecture.md` §9:

> Tablets need outbound HTTPS to the API. LAN printers need the agent. Token TVs are just browsers.
>
> If the shop has no public IP, that is fine — all connections are outbound or browser-originated.

### Shop Wi-Fi honesty

`docs/offline-strategy.md` §6–§8:

> Practical V1 fallback: keep a paper token pad for total outages. TokenSystem is not the generator during a blackout.
>
> The API and Postgres are hosted with better uptime than shop Wi-Fi; the weak link is last-mile.

### Device types (schema)

`docs/database-design.md` §4.7:

> Purpose: Registered kiosk, KDS, TV, cashier browser, printer agent.
>
> type: `KIOSK`, `KITCHEN_DISPLAY`, `TOKEN_DISPLAY`, `CASHIER`, `PRINTER_AGENT`, `ADMIN`
>
> config: Station filter, printer binding, orientation

### Capabilities that stand in for “what hardware this shop has”

`docs/database-design.md` location capabilities:

> cashEnabled, upiEnabled, receiptPrintingEnabled, kitchenPrintingEnabled,
> digitalReceiptEnabled, customerPhoneEnabled, tokenDisplayEnabled,
> voiceAnnouncementEnabled, dineInEnabled, takeawayEnabled,
> mobileOrderingEnabled, kitchenStationRoutingEnabled

### Implementation status

`README.md`:

> This repository is in **Phase 0: architecture and design**. No application functionality has been implemented.

`docs/implementation-roadmap.md`:

> Documentation and ADRs only. No application, no UI, no SDKs, no migrations.

Printing + token TV are **Phase 5–6**, after foundation, menu, ordering, and payments.

---

## 6. How to use this with WhatsApp findings

| If WhatsApp says… | Repo alignment |
|---|---|
| Cheap Android tablet + wall TV + ₹2–3k thermal printer | **Matches** the intended architecture. |
| Need a Raspberry Pi in a wooden/metal kiosk with GPIO buttons | **New track.** Not designed; would be extra compute beside or instead of the tablet. API would still be the same cloud backend. |
| NFC staff login or tap-to-pay | **Not in V1.** Payments are UPI + cash only. |
| USB barcode scanner at kiosk | **Not designed.** Location QR is for customer phones. |
| Cloud prints to a vendor print API only | **Rejected** as the only path (ADR 0012). Agent-on-LAN is primary. |
| Full offline kiosk that issues tokens with no internet | **Rejected** for V1. Paper pad. |
| One expensive all-in-one restaurant kiosk (₹60k+) | **Explicitly out of scope.** |

When WhatsApp and this repo disagree, treat the repo as the **software/product constraint** and WhatsApp as the **field/hardware constraint** — then write a new ADR if the field constraint wins.
