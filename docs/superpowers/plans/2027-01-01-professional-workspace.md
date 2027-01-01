# Professional Workspace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox syntax.

**Goal:** Restyle the existing generator without functional changes.
**Architecture:** Preserve App state and handlers, update theme tokens and presentation; keep existing tabs and preview components.
**Tech Stack:** React, Tailwind 4, Base UI, Vite, Vitest.
**Spec:** docs/superpowers/specs/2027-01-01-professional-workspace-design.md

## Global constraints
No new dependencies, network requests, configuration logic, storage changes, or security/CSP changes. Keep light/dark, desktop and mobile workflows.

## Review focus
- Desktop navigation orientation and all six tab choices remain accessible.
- Mobile at 320–390px can reach all navigation and export controls.
- Default/loaded profiles and settings still generate identical JSON.
- Long labels, input errors and dialogs retain usable contrast and focus.
- Production build prerender still omits real config secrets.

## Task 1: Professional layout + theme
- [x] Baseline npm test (349) and npm run build.
- [x] Add a render test proving the navigation landmark, existing actions and preview.
- [x] Run test, expect missing workspace landmark.
- [x] Update src/index.css, src/styles.css, src/App.tsx and shared tabs visual wiring; use existing icons and CSS media layout. Use no new runtime dependencies.
- [x] Run render test, full npm test and npm run build.
- [x] Inspect local production preview at desktop/mobile sizes; exercise paste, settings, preview and download trigger with sample data only. Theme color pairs checked statically in light/dark; light visual not manually rendered in system-dark browser.
- [x] Review diff and verify unchanged core files; commit on isolated redesign branch, not main. No remote publication yet.

Verification: 351/351 Vitest tests, production build succeeds, existing chunk-size warning remains; desktop, 1280px, 1024px, 390px and 320px browser smoke checks. The download event fired, but the browser did not return a local download path; exported file content was not inspected in the browser. Core JSON, parsing and storage have full existing unit coverage.
