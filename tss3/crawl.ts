/**
 * @file
 * The crawling layer of TSS3: slow, cookie-authenticated, resumable.
 *
 * 1. Get the term's full list of section IDs from Class Planner's public
 *    catalog search (no login needed), and cache it.
 * 2. Split the sections that are not cached yet into batches and request
 *    /schedules/<query> for each batch with the user's cookie, one request at
 *    a time with a pause between requests.
 * 3. Save each raw response to the cache right away, so a stopped run can be
 *    resumed by running the same command again.
 *
 * Any 401/403/429, redirect, or unexpected status stops the run immediately.
 * Server errors (5xx) and network errors are retried a couple of times first.
 */

import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import z from 'zod'
import {
  encodeQuery,
  errorSchema,
  type SectionId,
  sectionIdSchema,
  xhrHeaders
} from './shared.ts'

const BASE = 'https://classplanner.apps.ucsd.edu/api/v1'
const CACHE_ROOT = fileURLToPath(new URL('.cache/', import.meta.url))

/** Max page size the public catalog search accepts. */
const PUBLIC_PAGE_SIZE = 48
/** Pause between public catalog requests. */
const PUBLIC_INTERVAL_MS = 1500
/**
 * Default for the most courses one batch may span. tss2/api.ts quotes the
 * server as "Schedules are limited to 12 distinct courses."; as of Dec 2026 the
 * server says 15 (HTTP 400 "Schedules are limited to 15 distinct courses.").
 * 12 leaves a margin.
 */
export const DEFAULT_MAX_COURSES = 12
/**
 * Default for the most sections one batch may have. The server allows 128
 * (HTTP 400 "List should have at most 128 items" above that); 100 leaves a
 * margin. A course with more sections than this, or that doesn't fit in the
 * current batch, continues in the next batch; the conversion groups sections
 * by course afterwards, so where a course is split doesn't matter.
 */
export const DEFAULT_BATCH_SIZE = 100
const SERVER_ERROR_RETRIES = 2
const SERVER_ERROR_WAIT_MS = 60_000

/** Thrown when crawling must stop; the message says why and what to do. */
export class StopError extends Error {}

// Public catalog responses. Non-strict on purpose: only the fields used here
// are checked, so unrelated changes to the public API don't break crawling.
const publicTermsSchema = z.object({
  terms: z.array(
    z.object({
      term_code: z.string(),
      course_count: z.int(),
      section_count: z.int(),
      last_full_refresh_at: z.string()
    })
  )
})
const publicSearchSchema = z.object({
  total: z.int(),
  courses: z.array(
    z.object({
      module_code: z.string(),
      sections: z.array(z.object({ section_id: sectionIdSchema }))
    })
  )
})

export type SectionList = {
  term: string
  fetchedAt: string
  courses: { course: string; sectionIds: SectionId[] }[]
}

/** One saved /schedules result, covering every section in `requested`. */
export type CachedBatch = {
  term: string
  fetchedAt: string
  requested: SectionId[]
  /** Sections the server said don't exist (404); not in `body`. */
  missing: SectionId[]
  /** Raw JSON of the 200 response; null if every section was missing. */
  body: unknown
}

const termDir = (term: string) => join(CACHE_ROOT, term)
const batchDir = (term: string) => join(termDir(term), 'batches')
const sectionListPath = (term: string) => join(termDir(term), 'sections.json')
/**
 * Cache file name for a batch: SHA-256 of its encoded query. The encoded query
 * itself can't be used: it grows ~18 characters per section (over macOS's
 * 255-character file name limit past 12 sections) and can contain '/'.
 * Nothing reads the file name back; the batch's sections are in the file.
 */
const fileKey = (query: string) =>
  createHash('sha256').update(query).digest('hex')

/**
 * Writes JSON to a temporary file, then renames it into place. A rename is
 * atomic, so an interruption (e.g. Ctrl+C) never leaves a half-written cache
 * file behind; at worst a leftover `.tmp` file, which is ignored.
 */
async function writeJsonAtomic (path: string, data: unknown): Promise<void> {
  const tmp = `${path}.tmp`
  await writeFile(tmp, JSON.stringify(data))
  await rename(tmp, path)
}

async function readJson<T> (path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf-8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw error
  }
}

async function getPublicJson (url: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(url, init)
  if (!response.ok) {
    throw new StopError(
      `Public catalog returned HTTP ${response.status} for ${url}; stopping.`
    )
  }
  return response.json()
}

export async function getTermInfo (term: string) {
  const { terms } = publicTermsSchema.parse(
    await getPublicJson(`${BASE}/public/catalog/terms`, {
      headers: xhrHeaders
    })
  )
  return terms.find(t => t.term_code === term) ?? null
}

/** Section list for the term: from cache, or fetched from the public API. */
export async function getSectionList (term: string): Promise<SectionList> {
  const cached = await readJson<SectionList>(sectionListPath(term))
  if (cached) {
    return cached
  }

  const byCourse = new Map<string, Set<SectionId>>()
  const seen = new Set<SectionId>()
  let total = Infinity
  for (let offset = 0; offset < total; offset += PUBLIC_PAGE_SIZE) {
    if (offset > 0) {
      await sleep(PUBLIC_INTERVAL_MS)
    }
    const page = publicSearchSchema.parse(
      await getPublicJson(`${BASE}/public/catalog/courses/search`, {
        method: 'POST',
        headers: { ...xhrHeaders, 'content-type': 'application/json' },
        // Same body the Class Planner search page sends, minus filters
        body: JSON.stringify({
          term_code: term,
          q: '',
          section_id: [],
          subject_code: [],
          academic_level: [],
          unit: [],
          instructor: [],
          instructor_query: '',
          instructor_match: 'contains',
          title_query: '',
          title_match: 'contains',
          instruction_type: [],
          availability: 'any',
          delivery: 'any',
          day_code: [],
          earliest_start: null,
          latest_end: null,
          sort: 'relevance',
          direction: 'asc',
          offset,
          limit: PUBLIC_PAGE_SIZE
        })
      })
    )
    total = page.total
    for (const { module_code, sections } of page.courses) {
      for (const { section_id } of sections) {
        if (!seen.has(section_id)) {
          seen.add(section_id)
          let ids = byCourse.get(module_code)
          if (!ids) {
            ids = new Set()
            byCourse.set(module_code, ids)
          }
          ids.add(section_id)
        }
      }
    }
    process.stderr.write(
      `\rsection list: ${Math.min(offset + PUBLIC_PAGE_SIZE, total)}/${total} courses`
    )
  }
  process.stderr.write('\n')

  const list: SectionList = {
    term,
    fetchedAt: new Date().toISOString(),
    courses: Array.from(byCourse, ([course, ids]) => ({
      course,
      sectionIds: Array.from(ids).sort()
    })).sort((a, b) => a.course.localeCompare(b.course))
  }
  await mkdir(termDir(term), { recursive: true })
  await writeJsonAtomic(sectionListPath(term), list)
  return list
}

export async function readCachedBatches (term: string): Promise<CachedBatch[]> {
  let files: string[]
  try {
    files = await readdir(batchDir(term))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return []
    }
    throw error
  }
  return Promise.all(
    files
      .filter(file => file.endsWith('.json'))
      .sort()
      .map(async file =>
        JSON.parse(await readFile(join(batchDir(term), file), 'utf-8'))
      )
  )
}

/**
 * Splits sections into batches of at most `batchSize` sections from at most
 * `maxCourses` courses, keeping each course's sections together.
 */
export function buildBatches (
  courses: SectionList['courses'],
  batchSize: number,
  maxCourses: number = DEFAULT_MAX_COURSES
): SectionId[][] {
  const batches: SectionId[][] = []
  let current: SectionId[] = []
  let currentCourses = new Set<string>()
  for (const { course, sectionIds } of courses) {
    for (const id of sectionIds) {
      if (
        current.length >= batchSize ||
        (!currentCourses.has(course) && currentCourses.size >= maxCourses)
      ) {
        batches.push(current)
        current = []
        currentCourses = new Set()
      }
      current.push(id)
      currentCourses.add(course)
    }
  }
  if (current.length > 0) {
    batches.push(current)
  }
  return batches
}

// Only the section IDs of a /schedules response, for checking completeness.
// Timed sections are in timed_events; the rest (e.g. EL) in course_details.
const returnedIdsSchema = z.object({
  timed_events: z.array(
    z.object({ section: z.object({ section_id: sectionIdSchema }) })
  ),
  course_details: z.record(
    z.string(),
    z.object({ sections: z.array(z.object({ section_id: sectionIdSchema })) })
  )
})
export function returnedSectionIds (body: unknown): Set<SectionId> {
  const parsed = returnedIdsSchema.safeParse(body)
  if (!parsed.success) {
    throw new StopError(
      `Unexpected /schedules response shape; not saving this batch. ${parsed.error.message.slice(0, 300)}`
    )
  }
  return new Set([
    ...parsed.data.timed_events.map(event => event.section.section_id),
    ...Object.values(parsed.data.course_details).flatMap(course =>
      course.sections.map(section => section.section_id)
    )
  ])
}

/**
 * Compares the cache with the public section list: how many listed sections
 * /schedules returned, and which it reported as not found (404).
 */
export async function checkAgainstList (term: string) {
  const list = await getSectionList(term)
  const listed = list.courses.flatMap(course => course.sectionIds)
  const batches = await readCachedBatches(term)
  const covered = new Set(batches.flatMap(batch => batch.requested))
  const notFound = batches.flatMap(batch => batch.missing)
  return {
    listed: listed.length,
    notRequested: listed.filter(id => !covered.has(id)),
    notFound,
    returned: listed.filter(id => covered.has(id)).length - notFound.length
  }
}

type ScheduleResponse =
  | { kind: 'ok'; body: unknown }
  | { kind: 'missing'; missing: SectionId[] }

/** One /schedules request. Never retries 4xx; stops instead. */
async function requestSchedule (
  term: string,
  sectionIds: SectionId[],
  cookie: string
): Promise<ScheduleResponse> {
  const url = `${BASE}/schedules/${encodeQuery({ sectionIds: new Set(sectionIds), term })}`
  for (let attempt = 0; ; attempt++) {
    let response: Response
    try {
      response = await fetch(url, {
        headers: { ...xhrHeaders, cookie },
        // Don't silently follow a redirect to the login page
        redirect: 'manual'
      })
    } catch (error) {
      if (attempt < SERVER_ERROR_RETRIES) {
        console.error(`network error (${String(error)}); retrying in 60 s`)
        await sleep(SERVER_ERROR_WAIT_MS)
        continue
      }
      throw new StopError(`Network error, gave up after retries: ${String(error)}`)
    }

    const { status } = response
    if (status === 200) {
      return { kind: 'ok', body: await response.json() }
    }
    if (status === 404) {
      const missing = errorSchema
        .parse(await response.json())
        .detail.missing.map(m => m.section_id)
      if (missing.length === 0 || missing.some(id => !sectionIds.includes(id))) {
        throw new StopError(
          `404 listed unexpected missing sections (${missing.join(', ')}); stopping.`
        )
      }
      return { kind: 'missing', missing }
    }
    if (status === 401 || status === 403) {
      throw new StopError(
        `HTTP ${status}: the login cookie was rejected or has expired. Sign in to Class Planner again, update TSS_COOKIE, and rerun to continue.`
      )
    }
    if (status === 429) {
      throw new StopError(
        'HTTP 429: rate limited. Wait (at least an hour) before rerunning, and consider a longer --interval.'
      )
    }
    if (status >= 300 && status < 400) {
      throw new StopError(
        `HTTP ${status} redirect to ${response.headers.get('location')}; probably signed out. Sign in again, update TSS_COOKIE, and rerun.`
      )
    }
    if (status >= 500 && attempt < SERVER_ERROR_RETRIES) {
      console.error(`HTTP ${status}; retrying in 60 s`)
      await sleep(SERVER_ERROR_WAIT_MS)
      continue
    }
    const text = await response.text().catch(() => '')
    throw new StopError(`HTTP ${status}; stopping. Response: ${text.slice(0, 300)}`)
  }
}

export type CrawlOptions = {
  /** Value of the Cookie header; not needed for a dry run. */
  cookie: string | null
  intervalMs: number
  batchSize: number
  /** Most courses one batch may span. */
  maxCourses: number
  /** Stop after this many /schedules requests (for small test runs). */
  maxRequests: number | null
  /** Only report what would be requested; send no /schedules requests. */
  dryRun: boolean
}
export type CrawlResult = {
  totalSections: number
  doneSections: number
  complete: boolean
  requestsSent: number
}

function formatDuration (ms: number): string {
  const minutes = Math.round(ms / 60_000)
  return minutes < 60
    ? `${minutes} min`
    : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

export async function crawl (
  term: string,
  options: CrawlOptions
): Promise<CrawlResult> {
  const list = await getSectionList(term)
  const covered = new Set(
    (await readCachedBatches(term)).flatMap(batch => batch.requested)
  )
  const totalSections = list.courses.reduce(
    (sum, c) => sum + c.sectionIds.length,
    0
  )
  const remaining = list.courses
    .map(c => ({
      course: c.course,
      sectionIds: c.sectionIds.filter(id => !covered.has(id))
    }))
    .filter(c => c.sectionIds.length > 0)
  const batches = buildBatches(remaining, options.batchSize, options.maxCourses)
  let doneSections = totalSections - remaining.reduce(
    (sum, c) => sum + c.sectionIds.length,
    0
  )

  console.error(
    `${term}: ${totalSections} sections in ${list.courses.length} courses (section list from ${list.fetchedAt})`
  )
  console.error(
    `already cached: ${doneSections}; remaining: ${totalSections - doneSections} sections in ${batches.length} batches (at most ${options.maxCourses} courses${Number.isFinite(options.batchSize) ? ` and ${options.batchSize} sections` : ', all their sections'} each)`
  )
  if (batches.length > 0) {
    console.error(
      `estimated time at one request every ${options.intervalMs / 1000} s: ~${formatDuration(batches.length * options.intervalMs)} (more if some sections 404)`
    )
  }

  const result = (requestsSent: number): CrawlResult => ({
    totalSections,
    doneSections,
    complete: doneSections === totalSections,
    requestsSent
  })
  if (options.dryRun || batches.length === 0) {
    return result(0)
  }
  if (!options.cookie) {
    throw new StopError('Set TSS_COOKIE to the Cookie header from a signed-in Class Planner request.')
  }

  await mkdir(batchDir(term), { recursive: true })
  let requestsSent = 0
  const startTime = Date.now()
  for (const [i, batch] of batches.entries()) {
    const missing: SectionId[] = []
    let pending = batch
    let body: unknown = null
    // A 404 names the sections that don't exist; request the rest again.
    while (pending.length > 0) {
      if (options.maxRequests !== null && requestsSent >= options.maxRequests) {
        console.error(`reached --max-requests ${options.maxRequests}; stopping.`)
        return result(requestsSent)
      }
      if (requestsSent > 0) {
        await sleep(options.intervalMs)
      }
      requestsSent++
      const response = await requestSchedule(term, pending, options.cookie)
      if (response.kind === 'ok') {
        body = response.body
        break
      }
      missing.push(...response.missing)
      pending = pending.filter(id => !response.missing.includes(id))
    }

    // Every requested section must come back (or have been reported as not
    // found). If some are silently left out, we've probably hit a limit, so
    // stop without saving this batch.
    if (body !== null) {
      const returned = returnedSectionIds(body)
      const absent = batch.filter(
        id => !missing.includes(id) && !returned.has(id)
      )
      if (absent.length > 0) {
        throw new StopError(
          `The server returned only ${batch.length - missing.length - absent.length} of the ${batch.length - missing.length} sections requested; not saving this batch. Absent: ${absent.slice(0, 10).join(', ')}${absent.length > 10 ? ', ...' : ''}`
        )
      }
    }

    const cached: CachedBatch = {
      term,
      fetchedAt: new Date().toISOString(),
      requested: batch,
      missing,
      body
    }
    await writeJsonAtomic(
      join(batchDir(term), `${fileKey(encodeQuery({ sectionIds: new Set(batch), term }))}.json`),
      cached
    )
    doneSections += batch.length

    const elapsed = Date.now() - startTime
    const left = batches.length - (i + 1)
    console.error(
      `[${i + 1}/${batches.length}] ${batch.length} sections` +
        (missing.length > 0 ? ` (${missing.length} not found)` : '') +
        ` | ${doneSections}/${totalSections} done` +
        (left > 0 ? ` | ~${formatDuration((elapsed / (i + 1)) * left)} left` : '')
    )
  }
  return result(requestsSent)
}
