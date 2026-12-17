# TSS3

Class Planner's `/schedules` endpoint (the one tss2 uses, and the only one with
rooms) now requires signing in. TSS3 is tss2 with a different crawling layer:

- the term's section IDs come from Class Planner's **public** catalog search
  (no login), instead of guessing IDs from 0 upwards;
- `/schedules` is requested with **your signed-in cookie**, **one request at a
  time**, with a pause between requests (default 15 s);
- every response is **cached** in `tss3/.cache/<term>/`, so a stopped run
  continues where it left off when you run the same command again;
- it **stops immediately** on 401/403 (cookie expired), 429 (rate limited), a
  redirect, or any unexpected status. Server errors (5xx) are retried twice.
- every response is **checked**: if the server leaves out any requested
  section, it stops without saving that batch. When all sections are cached it
  prints how many sections of the public list `/schedules` returned; that
  match is the success criterion.

The output files and their format are the same as tss2's. Schemas, conversion
and `coursesToFile()` are copied verbatim from tss2 (see the file headers);
tss3/ imports nothing from tss/ or tss2/.

## Usage

Run from the `uxdy/` root (needs `npm ci` once, for zod).

1. Sign in at <https://classplanner.apps.ucsd.edu/>. In DevTools → Network,
   click any request to `/api/v1/...` and copy the value of its `Cookie`
   request header.
2. Paste it between the single quotes in `tss3/.env` (git-ignored; don't
   commit or share it):

   ```sh
   TSS_COOKIE='...'
   ```

   The script reads `tss3/.env` itself. A `TSS_COOKIE` set in the shell takes
   precedence over the file.

3. Run:

   ```sh
   node tss3/coursesToFile.ts WI27 --dry-run          # what would be requested, how long; no login requests
   node tss3/coursesToFile.ts WI27 --max-requests 1   # send one login request, then stop
   node tss3/coursesToFile.ts WI27                    # crawl everything left; rerun to resume
   ```

When every section is cached, it writes `classrooms-WI27.txt` and
`classrooms-WI27-full.txt` to the current directory, like tss2. Until then it
writes nothing.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--dry-run` | off | Show the plan (sections, batches, estimated time). Sends no `/schedules` requests and writes no output. |
| `--max-requests N` | none | Stop after N `/schedules` requests. For small test runs. |
| `--interval SECONDS` | 15 | Pause between `/schedules` requests. |
| `--max-courses N` | 12 | Courses per request. The server allows 15 (HTTP 400 "Schedules are limited to 15 distinct courses." above that); 12 leaves a margin. |
| `--batch-size N` | 100 | Most sections per request. The server allows 128 (HTTP 400 "List should have at most 128 items" above that); 100 leaves a margin. A course that doesn't fit continues in the next request; sections are grouped by course afterwards, so that doesn't affect the output. |

Changing `--batch-size` or `--max-courses` between runs is fine: only uncached
sections are requested.

## Cache

`tss3/.cache/<term>/sections.json` is the section list;
`tss3/.cache/<term>/batches/*.json` are raw `/schedules` responses (no cookie
is ever written). Delete `tss3/.cache/<term>/` to start over for that term.
