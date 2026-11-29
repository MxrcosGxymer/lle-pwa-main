import type { APIRoute } from 'astro';
import { signActaToken, verifyActaRequest } from '../../../lib/acta-auth';

export const prerender = false;

export const GET: APIRoute = async ({ request, cookies }) => {
	const auth = await verifyActaRequest(request, cookies);
	if (!auth.valid) {
		return new Response(JSON.stringify({ authenticated: false }), {
			status: 200,
			headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
		});
	}

	const token = await signActaToken(auth.user);
	return new Response(
		JSON.stringify({
			authenticated: true,
			username: auth.user.username,
			role: auth.user.role,
			token,
		}),
		{
			status: 200,
			headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
		},
	);
};
