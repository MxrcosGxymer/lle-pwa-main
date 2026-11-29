import type { AstroCookies } from 'astro';
import { login as adminLogin, SESSION_COOKIE, verifySession } from './auth';
import { getActaSyncSecret } from './runtime';

export type ActaRole = 'admin' | 'anotador' | 'arbitro';

export interface ActaUser {
	username: string;
	role: ActaRole;
}

const TOKEN_TTL_SEC = 12 * 60 * 60; // 12 hours

function getSigningSecret(): string {
	return getActaSyncSecret() || 'lle-acta-integrated-secret-2026';
}

function getFallbackAccounts(): Record<string, { password: string; role: ActaRole }> {
	return {
		LigaLocal: { password: 'TKNXO1326', role: 'admin' },
		anotador: { password: 'anotador1234', role: 'anotador' },
		arbitro: { password: 'arbitro1234', role: 'arbitro' },
	};
}

function toBase64Url(bytes: Uint8Array): string {
	let bin = '';
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str: string): Uint8Array<ArrayBuffer> {
	const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
	const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
	const out = new Uint8Array(new ArrayBuffer(bin.length));
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

async function hmacSign(data: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(getSigningSecret()),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	);
	const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
	return toBase64Url(new Uint8Array(sig));
}

export async function signActaToken(user: ActaUser): Promise<string> {
	const payload = {
		u: user.username,
		r: user.role,
		exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SEC,
	};
	const body = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
	const sig = await hmacSign(body);
	return `acta.${body}.${sig}`;
}

export async function verifyActaToken(token: string): Promise<ActaUser | null> {
	if (!token.startsWith('acta.')) return null;
	const parts = token.split('.');
	if (parts.length !== 3) return null;
	const [, body, sig] = parts;
	const expected = await hmacSign(body);
	if (sig.length !== expected.length) return null;
	let diff = 0;
	for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
	if (diff !== 0) return null;

	try {
		const decoded = JSON.parse(new TextDecoder().decode(fromBase64Url(body))) as {
			u: string;
			r: ActaRole;
			exp: number;
		};
		if (!decoded.exp || decoded.exp < Math.floor(Date.now() / 1000)) return null;
		return { username: decoded.u, role: decoded.r };
	} catch {
		return null;
	}
}

export function mapAdminRoleToActa(role: 'admin' | 'referee'): ActaRole {
	return role === 'admin' ? 'admin' : 'arbitro';
}

export async function authenticateActaLogin(
	username: string,
	password: string,
): Promise<
	| { ok: true; token: string; role: ActaRole; username: string; adminSessionToken?: string }
	| { ok: false; reason: 'invalid' | 'locked' }
> {
	const cleanUser = username.trim();

	const adminRes = await adminLogin(cleanUser, password);
	if (adminRes.ok) {
		return {
			ok: true,
			token: adminRes.token,
			role: mapAdminRoleToActa(adminRes.user.role),
			username: adminRes.user.username,
			adminSessionToken: adminRes.token,
		};
	}

	const accounts = getFallbackAccounts();
	const matchedKey = Object.keys(accounts).find(
		(k) => k.toLowerCase() === cleanUser.toLowerCase(),
	);
	if (matchedKey && accounts[matchedKey].password === password) {
		const user: ActaUser = { username: matchedKey, role: accounts[matchedKey].role };
		const token = await signActaToken(user);
		return { ok: true, token, role: user.role, username: user.username };
	}

	return { ok: false, reason: adminRes.reason };
}

export async function verifyActaRequest(
	request: Request,
	cookies: AstroCookies,
): Promise<{ valid: true; user: ActaUser } | { valid: false }> {
	const authHeader = request.headers.get('authorization')?.trim() ?? '';
	const bearer = authHeader.replace(/^Bearer\s+/i, '').trim();

	if (bearer) {
		if (bearer.startsWith('acta.')) {
			const actaUser = await verifyActaToken(bearer);
			if (actaUser) return { valid: true, user: actaUser };
		} else {
			const sess = await verifySession(bearer);
			if (sess.valid && sess.user) {
				return {
					valid: true,
					user: {
						username: sess.user.username,
						role: mapAdminRoleToActa(sess.user.role),
					},
				};
			}
		}
	}

	const cookieToken = cookies.get(SESSION_COOKIE)?.value;
	if (cookieToken) {
		const sess = await verifySession(cookieToken);
		if (sess.valid && sess.user) {
			return {
				valid: true,
				user: {
					username: sess.user.username,
					role: mapAdminRoleToActa(sess.user.role),
				},
			};
		}
	}

	return { valid: false };
}
