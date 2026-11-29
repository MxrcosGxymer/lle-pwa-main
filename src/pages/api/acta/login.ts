import type { APIRoute } from 'astro';
import { authenticateActaLogin } from '../../../lib/acta-auth';
import { SESSION_COOKIE } from '../../../lib/auth';

export const prerender = false;

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
	});
}

export const POST: APIRoute = async ({ request, cookies, url }) => {
	let body: { username?: string; password?: string };
	try {
		body = (await request.json()) as { username?: string; password?: string };
	} catch {
		return json({ error: 'JSON inválido' }, 400);
	}

	const username = body.username?.trim() ?? '';
	const password = body.password ?? '';
	if (!username || !password) {
		return json({ error: 'Usuario y contraseña obligatorios' }, 400);
	}

	const res = await authenticateActaLogin(username, password);
	if (!res.ok) {
		const status = res.reason === 'locked' ? 429 : 401;
		const error =
			res.reason === 'locked'
				? 'Demasiados intentos. Espera 15 minutos.'
				: 'Credenciales incorrectas';
		return json({ error }, status);
	}

	if (res.adminSessionToken) {
		cookies.set(SESSION_COOKIE, res.adminSessionToken, {
			path: '/',
			httpOnly: true,
			sameSite: 'strict',
			secure: url.protocol === 'https:',
			maxAge: 8 * 60 * 60,
		});
	}

	return json({
		token: res.token,
		role: res.role,
		username: res.username,
	});
};
