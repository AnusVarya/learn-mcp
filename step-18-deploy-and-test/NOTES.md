# Step 18 notes

<!-- First line of this file, once production is live: https://learn-mcp-step-18.anastoufiq-c.workers.dev/mcp -->

## Rollback drill

Rollback drill on staging (2026-12-21): uploaded the same code as a drill version (f2407732), sent it 10% and then 100% of traffic, and rolled back to the previous version (08cc34fa) both times, in __ s from 10% and __ s from 100%. Staging still answered tool calls afterwards. Details in RELEASE-CHECKLIST.md, Drill log.
