import { languages } from '../i18n'

/** Interface languages Fluid Speech Pro cannot transcribe, with the tag Apple
 *  Dictation takes instead. The model's own list is `FluidSpeech.languages` in
 *  mac/Sources/CiaobotMac/FluidSpeech.swift; the test compares the two. */
export const appleOnlyDictation: Partial<Record<keyof typeof languages, string>> = { tr: 'tr-TR' }

/** What one dictation asks for. On Auto the app would hand Fluid Speech Pro any
 *  speech, so an interface language it lacks is named, and Apple takes over.
 *  A language the person picked is never changed. */
export function dictationLanguage(chosen: string, interfaceLanguage: keyof typeof languages): string {
  return chosen === 'auto' ? appleOnlyDictation[interfaceLanguage] ?? chosen : chosen
}
