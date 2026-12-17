/**
 * @file
 * Pieces TSS3 needs from tss/index.ts and tss/headers.ts, copied so that tss3/
 * does not import from tss/ or tss2/. Copied verbatim except where marked.
 */

import z from 'zod'

// From tss/headers.ts (xhrHeaders). Changed: sec-ch-ua-platform is "macOS"
// instead of "Windows". Like the original, there is no user-agent header.
export const xhrHeaders = {
  accept: '*/*',
  'accept-language': 'en-CA,en-US;q=0.9,en;q=0.8',
  'sec-ch-ua':
    '"Not;A=Brand";v="8", "Chromium";v="150", "Google Chrome";v="150"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"macOS"',
  'sec-fetch-dest': 'empty',
  'sec-fetch-mode': 'cors',
  'sec-fetch-site': 'same-origin'
}

// Everything below is from tss/index.ts.

const locationDetailSchema = z.strictObject({
  type: z.literal([
    'Seminar',
    'Final',
    'Lecture',
    'Lab',
    'Discussion',
    'Pr',
    'Studio',
    'Tutorial',
    'Midterm',
    'Fw',
    'Independent Study',
    'It',
    'Other',
    'Cl',
    'Co',
    'Ot'
  ]),
  // e.g. 'CENTR 115' or '' or 'tba' or 'Remote'
  location: z.union([
    z.templateLiteral([z.string(), ' ', z.string()]),
    z.literal(''),
    z.literal('tba'),
    z.literal('Remote')
  ]),
  // e.g. 'Center Hall, Room 115 - Lecture Hall'
  details: z.string(),
  // e.g. '6:30 PM–7:50 PM' or ''
  time: z.union([
    z.templateLiteral([z.string(), '–', z.string()]),
    z.literal('')
  ]),
  // Seems to be false iff location and details are '' or location is 'tba'
  is_actionable: z.boolean()
})
const meetingSchema = z.strictObject({
  label: z.literal(['Final', 'Midterm', 'Other', 'Class']),
  // e.g. '12/7/26' or 'TBA'
  day: z.union([
    z.templateLiteral([z.number(), '/', z.number(), '/', z.number()]),
    z.literal('TBA')
  ]),
  // e.g. '7:00pm-9:59pm'
  time: z.union([
    z.templateLiteral([z.string(), '-', z.string()]),
    z.literal('TBA')
  ]),
  // e.g. 'CENTR 115' or 'TBA' or 'Remote' or 'tba'
  location: z.union([
    z.templateLiteral([z.string(), ' ', z.string()]),
    z.literal('TBA'),
    z.literal('tba'),
    z.literal('Remote')
  ])
})
const normalMeetingTypeSchema = z.literal([
  'Seminar',
  'Lecture',
  'Lab',
  'Discussion',
  'Pr',
  'Studio',
  'Tutorial',
  'Fw',
  'Independent Study',
  'It',
  'Cl',
  'Co',
  'Ot'
])
export type NormalMeetingType = z.infer<typeof normalMeetingTypeSchema>
export const sectionIdSchema = z.templateLiteral([
  z.literal(['E ', 'EL']),
  z.number()
])
const sectionSchema = z.strictObject({
  heading: normalMeetingTypeSchema,
  // e.g. '002-000-LE'
  section_code: z.templateLiteral([
    z.number(),
    '-',
    z.number(),
    '-',
    z.literal([
      'SE',
      'LE',
      'LA',
      'DI',
      'PR',
      'ST',
      'TU',
      'FW',
      'IN',
      'IT',
      'CL',
      'CO',
      'OT'
    ])
  ]),
  // e.g. 'E 00000960'
  section_id: sectionIdSchema,
  instruction_type: z.literal([
    'se',
    'lecture',
    'lab',
    'discussion',
    'pr',
    'st',
    'tu',
    'fw',
    'in',
    'it',
    'cl',
    'co',
    'ot'
  ]),
  // e.g. 'CENTR 115' or 'TBA' or 'tba'. Changed from tss/index.ts: also
  // 'Remote', used for remote sections as of WI27
  location: z.union([
    z.templateLiteral([z.string(), ' ', z.string()]),
    z.literal('TBA'),
    z.literal('tba'),
    z.literal('Remote')
  ]),
  location_details: z.array(locationDetailSchema),
  // Not sure how they handle multiple instructors, or if this differs within
  // the same course. Can be 'TBA'
  instructors: z.string(),
  status: z.literal(['AC', 'Cancelled', 'Waitlist Only']),
  seats: z.union([
    z.templateLiteral([z.int(), '/', z.int()]),
    z.templateLiteral([z.int(), '/', z.int(), ' (FULL)']),
    z.literal('Not open for direct booking')
  ]),
  waitlist: z.union([z.literal(''), z.templateLiteral([z.int()])]),
  meetings: z.array(meetingSchema)
})
export type Section = z.infer<typeof sectionSchema>
export const courseSchemaBase = z.strictObject({
  // Course code, e.g. 'CSE-011'
  class_name: z.templateLiteral([z.string(), '-', z.string()]),
  course_title: z.string(),
  // Instructor name, e.g. 'Michael Holst'; comma separated, e.g. 'Adam Bowers,
  // Michael Holst, Scott Tilton'. seems to represent all instructors inside
  // `sections` and thus can change depending on what sections were fetched (and
  // is probably redundant)
  subtitle: z.string(),
  sections: z.array(sectionSchema)
})

export const errorSchema = z.strictObject({
  detail: z.strictObject({
    message: z.literal('One or more selected sections were not found.'),
    missing: z.array(
      z.strictObject({
        term_code: z.string(),
        section_id: sectionIdSchema
      })
    )
  })
})

export type SectionId = `${'E ' | 'EL'}${number}`
export type Query = {
  sectionIds: Set<SectionId>
  term: string
}
export const encodeQuery = ({ sectionIds, term }: Query) =>
  'CS2' +
  btoa(
    JSON.stringify({
      // Must be sorted to be "canonical"
      s: Array.from(sectionIds).sort(),
      t: term
    })
  ).replace(/=+$/, '')
