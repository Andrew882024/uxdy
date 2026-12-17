/**
 * @file
 * TSS3 entry point. Same output as tss2/coursesToFile.ts (which is in the same
 * format as classrooms/scripts/coursesToFile.ts); only the crawling differs.
 * See tss3/README.md.
 *
 * usage: node tss3/coursesToFile.ts <term> [options]   (cookie: tss3/.env)
 *
 * Everything from isInPerson() through coursesToFile() is copied verbatim from
 * tss2/coursesToFile.ts lines 20-255. Only the imports and the main block at
 * the bottom are new.
 */

import { createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  checkAgainstList,
  crawl,
  DEFAULT_BATCH_SIZE,
  DEFAULT_MAX_COURSES,
  getTermInfo,
  readCachedBatches,
  StopError
} from './crawl.ts'
import {
  simplifySchedules,
  type SimplifiedSection,
  type SimplifiedSectionMeeting,
  type SimplifiedSectionMeetingBase,
  type SimplifiedSectionMeetingClass,
  type SimplifiedSectionMeetingExam
} from './schedule.ts'

function isInPerson (meeting: SimplifiedSectionMeeting): boolean {
  return meeting.location !== null
}

function * printTime (minutes: number): Generator<string> {
  yield Math.floor(minutes / 60)
    .toString()
    .padStart(2, '0')
  yield (minutes % 60).toString().padStart(2, '0')
}

const types: Record<
  SimplifiedSection['instructionType'] | SimplifiedSectionMeetingExam['kind'],
  string
> = {
  se: 'SE',
  lecture: 'LE',
  lab: 'LA',
  discussion: 'DI',
  pr: 'PR',
  st: 'ST',
  tu: 'TU',
  fw: 'FW',
  in: 'IN',
  it: 'IT',
  cl: 'CL',
  co: 'CO',
  ot: 'OT',
  final: 'FI',
  midterm: 'MI',
  other: 'OT'
}
const DAYS = 'UMTWRFS'
function * printMeeting (
  meeting: SimplifiedSectionMeetingBase,
  instructionType:
    SimplifiedSection['instructionType'] | SimplifiedSectionMeetingExam['kind'],
  days?: SimplifiedSectionMeetingBase['day'][]
): Generator<string> {
  const [building, room] = (meeting.location?.room ?? 'TBA TBA').split(' ')
  yield building.padEnd(5)
  if (days) {
    yield days
      .map(day => DAYS.indexOf(day))
      .sort()
      .join('')
      // This is probably technically incorrect, ISIS supports up to all 7 days,
      // but whatever
      .padEnd(5)
  }
  yield types[instructionType]
  yield room.replace(/^B-/, 'B').padEnd(5)
  yield * printTime(meeting.start)
  yield * printTime(meeting.end)
}

export type CourseToFileOptions = {
  buildingsOnly: boolean
}
export function * coursesToFile (
  sections: SimplifiedSection[],
  { buildingsOnly }: CourseToFileOptions
): Generator<string> {
  const scrapeTime = sections.reduce(
    (cum, curr) =>
      curr.refreshDate !== null && curr.refreshDate > cum
        ? curr.refreshDate
        : cum,
    0
  )
  console.error(
    `debug: using scrape time ${new Date(scrapeTime).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' })}`
  )

  yield `V4${scrapeTime}\n`
  for (const [, courseSections] of Map.groupBy(
    sections,
    ({ subject, number }) => `${subject}-${number}`
  )
    .entries()
    .toArray()
    .sort((a, b) => a[0].localeCompare(b[0]))) {
    const groups = Map.groupBy(
      courseSections.toSorted(
        (a, b) =>
          a.sectionCode.localeCompare(b.sectionCode) ||
          a.sectionId.localeCompare(b.sectionId)
      ),
      // Pretty sure this is 1-indexed
      section => +section.sectionCode.split('-')[0]
    )
      .entries()
      .map(([groupCode, group]) => ({
        groupCode,
        meetings: group
          .values()
          .flatMap(
            (
              section
            ): Iterable<{
              meeting: SimplifiedSectionMeetingClass | null
              section: SimplifiedSection
              days: SimplifiedSectionMeetingBase['day'][]
            }> =>
              section.sectionId.startsWith('EL') && !buildingsOnly
                ? [{ meeting: null, section, days: [] }]
                : Map.groupBy(
                  section.meetings
                    .values()
                    .filter(meeting => meeting.kind === 'class')
                    .filter(meeting => !buildingsOnly || isInPerson(meeting)),
                  meeting =>
                    `${meeting.start} ${meeting.end} ${meeting.location?.room}`
                )
                  .values()
                  .map(group => ({
                    meeting: group[0],
                    section,
                    days: group.map(meeting => meeting.day)
                  }))
          )
          .toArray(),
        exams: group
          .values()
          .flatMap(section => section.meetings)
          .filter(meeting => meeting.kind !== 'class')
          .filter(exam => !buildingsOnly || isInPerson(exam))
          .toArray(),
        instructors: new Set(
          group
            .values()
            .flatMap(section =>
              section.instructors === ''
                ? []
                : // Note: may need to update if they ever add support for
                // multiple instructors
                section.instructors.split(', ')
            )
            .map(name => {
              // Best effort splitting of first and last name. Unfortunately
              // cannot handle both "Betancur Rodriguez, Ricard" and "Maltez,
              // Vivien Ileana"
              const parts = name.split(' ')
              return `${parts.slice(0, -1).join(' ')},${parts.at(-1)}`
            })
        )
      }))
      .filter(group => group.meetings.length > 0 || group.exams.length > 0)
      .toArray()
      .sort((a, b) => a.groupCode - b.groupCode)

    if (groups.length === 0) {
      continue
    }

    const [{ subject, number, courseTitle }] = courseSections
    yield subject.padEnd(4)
    // Remove leading zeroes because UI search isn't designed for them
    yield number.replace(/^0+/, '').padEnd(5)
    if (!buildingsOnly) {
      yield courseTitle
    }
    yield '\n'

    const cantUseLetterCode =
      groups.reduce((cum, curr) => Math.max(cum, curr.groupCode), 0) > 26
    const cantUseNumberCode = groups
      .values()
      .some(group => group.meetings.length > 1)
    if (cantUseLetterCode && cantUseNumberCode) {
      console.error(groups)
      throw new Error(
        `Can't use letter nor number code for ${subject}-${number}`
      )
    }
    // Prefer letter code
    const useLetterCode = !cantUseLetterCode

    for (const { groupCode, meetings, exams, instructors } of groups) {
      // We don't have access to the distinction between enrollable/unenrollable
      // meetings
      yield exams.length > 0 ? "'" : ' '

      const prefix = useLetterCode
        ? String.fromCharCode(65 + groupCode - 1)
        : groupCode.toString().padStart(3, '0')
      yield prefix
      if (useLetterCode) {
        yield '00'
      }

      if (!buildingsOnly) {
        yield '\t'
        yield Array.from(instructors).sort().join('\t')
      }
      yield '\n'

      for (const { meeting, section, days } of meetings) {
        yield section.capacity.toString().padStart(4, '0')

        if (meeting === null) {
          yield 'TBA  ' // building
          yield 'TBA  ' // days
          yield types[section.instructionType]
          yield 'TBA  ' // room
          yield 'TBA ' // start
          yield 'TBA ' // end
        } else {
          yield * printMeeting(meeting, section.instructionType, days)
        }

        yield prefix
        if (useLetterCode) {
          yield section.sectionCode.split('-')[1].slice(-2)
        }
      }
      yield '\n'

      if (exams.length > 0) {
        for (const exam of exams) {
          const specificDate = new Date(exam.specificDate)
          yield `${specificDate.getUTCFullYear().toString().padStart(4, '0')}${(
            specificDate.getUTCMonth() + 1
          )
            .toString()
            .padStart(2, '0')}${specificDate
            .getUTCDate()
            .toString()
            .padStart(2, '0')}`
          yield * printMeeting(exam, exam.kind)
        }
        yield '\n'
      }
    }
  }
}

const USAGE = `usage: node tss3/coursesToFile.ts <term> [options]

The login cookie is read from TSS_COOKIE in tss3/.env (or from the shell).

options:
  --dry-run           only show what would be requested; send no login requests
  --max-requests N    stop after N login requests (for small test runs)
  --interval SECONDS  pause between login requests (default 15)
  --max-courses N     courses per request (default 12; the server allows 15)
  --batch-size N      most sections per request (default 100; the server
                      allows 128)`

function fail (message: string): never {
  console.error(message)
  console.error()
  console.error(USAGE)
  process.exit(1)
}

function parseNumber (name: string, value: string): number {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) {
    fail(`${name} must be a positive number, got '${value}'`)
  }
  return number
}

if (import.meta.main) {
  let args
  try {
    args = parseArgs({
      allowPositionals: true,
      options: {
        'dry-run': { type: 'boolean', default: false },
        'max-requests': { type: 'string' },
        interval: { type: 'string', default: '15' },
        'batch-size': { type: 'string', default: String(DEFAULT_BATCH_SIZE) },
        'max-courses': { type: 'string', default: String(DEFAULT_MAX_COURSES) }
      }
    })
  } catch (error) {
    fail(String(error))
  }
  const { values, positionals } = args
  if (positionals.length !== 1) {
    fail('expected exactly one term code, e.g. WI27')
  }
  const [term] = positionals
  const intervalMs = parseNumber('--interval', values.interval) * 1000
  const batchSize = Math.floor(
    parseNumber('--batch-size', values['batch-size'])
  )
  const maxCourses = Math.floor(
    parseNumber('--max-courses', values['max-courses'])
  )
  const maxRequests =
    values['max-requests'] === undefined
      ? null
      : Math.floor(parseNumber('--max-requests', values['max-requests']))
  // Read TSS_COOKIE from tss3/.env if that file exists. A TSS_COOKIE already
  // set in the shell takes precedence (loadEnvFile doesn't override it).
  try {
    process.loadEnvFile(fileURLToPath(new URL('.env', import.meta.url)))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }
  // Accept the value with or without a leading "Cookie:"
  const cookie =
    process.env.TSS_COOKIE?.replace(/^\s*cookie:\s*/i, '').trim() || null

  let result
  try {
    const termInfo = await getTermInfo(term)
    if (!termInfo) {
      fail(`term ${term} is not listed by Class Planner's public catalog`)
    }
    console.error(
      `Class Planner lists ${term}: ${termInfo.course_count} courses, ${termInfo.section_count} sections, last refreshed ${termInfo.last_full_refresh_at}`
    )
    result = await crawl(term, {
      cookie,
      intervalMs,
      batchSize,
      maxCourses,
      maxRequests,
      dryRun: values['dry-run']
    })
  } catch (error) {
    if (error instanceof StopError) {
      console.error(`stopped: ${error.message}`)
      process.exit(1)
    }
    throw error
  }

  if (values['dry-run']) {
    console.error('dry run: no login requests sent, no files written')
    process.exit(0)
  }
  if (!result.complete) {
    console.error(
      `not finished: ${result.doneSections}/${result.totalSections} sections cached; no files written. Run the same command again to continue.`
    )
    process.exit(0)
  }

  // Success criterion: every section in the public list came back from
  // /schedules (each batch was already checked while crawling).
  const check = await checkAgainstList(term)
  console.error(
    `check against the public list: ${check.returned}/${check.listed} sections returned by /schedules` +
      (check.notFound.length > 0
        ? `; ${check.notFound.length} reported not found (404): ${check.notFound.slice(0, 10).join(', ')}${check.notFound.length > 10 ? ', ...' : ''}`
        : '') +
      (check.notRequested.length > 0
        ? `; ${check.notRequested.length} never requested (bug?)`
        : '')
  )

  const batches = await readCachedBatches(term)
  const sections = simplifySchedules(
    term,
    batches
      .filter(batch => batch.body !== null)
      .map(batch => ({
        label: `${batch.requested[0]}..${batch.requested.at(-1)} (${batch.fetchedAt})`,
        body: batch.body
      }))
  )
  await Promise.all(
    [false, true].map(async buildingsOnly => {
      await pipeline(
        coursesToFile(sections, { buildingsOnly }),
        createWriteStream(
          `classrooms-${term}${buildingsOnly ? '' : '-full'}.txt`
        )
      )
    })
  )
  console.error(
    `wrote classrooms-${term}.txt and classrooms-${term}-full.txt (${sections.length} sections)`
  )
}
