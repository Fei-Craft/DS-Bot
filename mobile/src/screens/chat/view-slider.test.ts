import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sliderValue } from './view-slider.ts'

test('a slider without a step keeps fractional values across its range', () => {
  assert.equal(sliderValue(0, 0, 0.25), 0)
  assert.equal(sliderValue(50, 0, 0.25), 0.125)
  assert.equal(sliderValue(60, 0, 0.25), 0.15)
  assert.equal(sliderValue(100, 0, 0.25), 0.25)
})

test('a slider with a step quantizes the offset from min, never from zero', () => {
  assert.equal(sliderValue(0, 5, 25, 10), 5)
  assert.equal(sliderValue(50, 5, 25, 10), 15)
  assert.equal(sliderValue(100, 5, 25, 10), 25)
  assert.equal(sliderValue(0, 0, 0.25, 0.05), 0)
  assert.equal(sliderValue(100, 0, 0.25, 0.05), 0.25)
  assert.equal(sliderValue(50, 0, 0.5, 0.1), 0.3)
})

test('a drag outside the track stays inside the declared range', () => {
  assert.equal(sliderValue(-20, 0, 10, 2), 0)
  assert.equal(sliderValue(140, 0, 10, 2), 10)
  assert.equal(sliderValue(-20, 0, 1), 0)
  assert.equal(sliderValue(140, 0, 1), 1)
})
