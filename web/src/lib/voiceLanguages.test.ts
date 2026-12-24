import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { languages } from '../i18n'
import { appleOnlyDictation } from './voiceLanguages'

it('names exactly the interface languages the installed Fluid model lacks', () => {
  const source = readFileSync(join(__dirname, '../../../mac/Sources/CiaobotMac/FluidSpeech.swift'), 'utf8')
  const list = /languages: Set<String> = \[([^\]]+)\]/.exec(source)![1]
  const fluid = new Set([...list.matchAll(/"([a-z]+)"/g)].map(match => match[1]))
  expect(fluid.size).toBeGreaterThan(20)
  expect(Object.keys(appleOnlyDictation)).toEqual(Object.keys(languages).filter(code => !fluid.has(code)))
})
