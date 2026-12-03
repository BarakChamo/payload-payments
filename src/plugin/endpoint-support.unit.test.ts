/**
 * @description Proves which origins may start a purchase: a configured host over HTTPS, or a
 * loopback `localhost` name over plain HTTP for a local stack running without TLS.
 */

import { describe, expect, it } from 'vitest'

import { allowedOrigin } from './endpoint-support.js'

const hosts = ['app.example.com', '*.localhost', 'localhost:*']

describe('allowedOrigin', () => {
	it('should accept a configured host over HTTPS', () => {
		// Given: the deployed application's origin
		// When / Then: it is the origin purchases return to
		expect(allowedOrigin('https://app.example.com', hosts)).toBe('https://app.example.com')
	})

	it('should accept a loopback name over plain HTTP', () => {
		// Given: a local stack whose proxy runs without TLS
		// When: purchases come from its portless name or a localhost port
		// Then: both are accepted with their scheme kept for the return URL
		expect(allowedOrigin('http://shop.localhost', hosts)).toBe(
			'http://shop.localhost',
		)
		expect(allowedOrigin('http://localhost:3000', hosts)).toBe('http://localhost:3000')
	})

	it('should refuse a configured public host over plain HTTP', () => {
		// Given: the deployed host reached without TLS
		// When / Then: the request is refused, since anything on the path could forge it
		expect(allowedOrigin('http://app.example.com', hosts)).toBeUndefined()
	})

	it('should refuse hosts that are not configured, and missing or malformed origins', () => {
		// Given: another site, a name that only ends like a loopback name, and no origin at all
		// When / Then: each is refused
		expect(allowedOrigin('https://evil.example', hosts)).toBeUndefined()
		expect(allowedOrigin('http://localhost.evil.example', hosts)).toBeUndefined()
		expect(allowedOrigin(null, hosts)).toBeUndefined()
		expect(allowedOrigin('not a url', hosts)).toBeUndefined()
	})
})
