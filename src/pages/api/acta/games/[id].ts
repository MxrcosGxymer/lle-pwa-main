import type { APIRoute } from 'astro';
import { verifyActaRequest } from '../../../../lib/acta-auth';
import {
	applyActaSync,
	deriveSyncPayloadFromActaState,
	ensureActaTables,
	type ActaGameState,
	type ActaGameSummary,
} from '../../../../lib/acta-sync';
import { getDb } from '../../../../lib/runtime';

export const prerender = false;

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
	});
}

export const GET: APIRoute = async ({ params, request, cookies }) => {
	const auth = await verifyActaRequest(request, cookies);
	if (!auth.valid) {
		return json({ error: 'No autenticado' }, 401);
	}

	const id = params.id ?? '';
	if (!id) return json({ error: 'ID inválido' }, 400);

	await ensureActaTables();
	const row = (await getDb()
		.prepare('SELECT state, locked FROM acta_games WHERE id = ?')
		.bind(id)
		.first()) as unknown as { state: string; locked: number } | null;

	if (!row) {
		return json({ error: 'No existe' }, 404);
	}

	return json({
		state: JSON.parse(row.state),
		locked: Boolean(row.locked),
	});
};

export const PUT: APIRoute = async ({ params, request, cookies }) => {
	const auth = await verifyActaRequest(request, cookies);
	if (!auth.valid) {
		return json({ error: 'No autenticado' }, 401);
	}

	const id = params.id ?? '';
	if (!id) return json({ error: 'ID inválido' }, 400);

	let body: { state?: ActaGameState; summary?: ActaGameSummary };
	try {
		body = (await request.json()) as { state?: ActaGameState; summary?: ActaGameSummary };
	} catch {
		return json({ error: 'JSON inválido' }, 400);
	}

	if (!body.state) {
		return json({ error: 'Falta state' }, 400);
	}

	await ensureActaTables();
	const db = getDb();
	const state = body.state;
	const summary = body.summary ?? {};

	const existing = (await db
		.prepare('SELECT id, locked, match_id FROM acta_games WHERE id = ?')
		.bind(id)
		.first()) as unknown as { id: string; locked: number; match_id: number | null } | null;

	if (existing && existing.locked) {
		if (auth.user.role !== 'admin') {
			return json({ error: 'Acta bloqueada' }, 423);
		}
		await db
			.prepare('INSERT INTO acta_audit_log (game_id, username, action) VALUES (?, ?, ?)')
			.bind(id, auth.user.username, 'Edición de acta bloqueada')
			.run();
	}

	let pwaMatchId: number | null =
		Number.isInteger(Number(state.meta?.pwaMatchId)) && Number(state.meta?.pwaMatchId) > 0
			? Number(state.meta?.pwaMatchId)
			: existing?.match_id ?? null;

	if (!pwaMatchId && id.startsWith('m')) {
		const parsed = Number.parseInt(id.slice(1), 10);
		if (Number.isInteger(parsed) && parsed > 0) pwaMatchId = parsed;
	}

	let pwaSynced = false;
	let pwaError: string | undefined;

	if (state.started || state.locked) {
		const mode: 'live' | 'final' = state.locked ? 'final' : 'live';
		const payload = deriveSyncPayloadFromActaState(
			{
				...state,
				id,
				meta: { ...state.meta, pwaMatchId },
			},
			summary,
			mode,
		);
		const syncRes = await applyActaSync(payload);
		if (syncRes.ok) {
			pwaSynced = true;
			pwaMatchId = syncRes.matchId;
			state.meta = { ...state.meta, pwaMatchId };
		} else {
			pwaError = syncRes.error;
		}
	}

	const token = state.token || `pub_${id}`;

	await db
		.prepare(
			`INSERT INTO acta_games (id, token, match_id, state, summary, locked, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
			 ON CONFLICT(id) DO UPDATE SET
			   token = excluded.token,
			   match_id = COALESCE(excluded.match_id, acta_games.match_id),
			   state = excluded.state,
			   summary = excluded.summary,
			   locked = excluded.locked,
			   updated_at = datetime('now')`,
		)
		.bind(
			id,
			token,
			pwaMatchId,
			JSON.stringify(state),
			JSON.stringify(summary),
			state.locked ? 1 : 0,
		)
		.run();

	return json({
		ok: true,
		pwaSynced,
		pwaMatchId,
		...(pwaError ? { pwaError } : {}),
	});
};

export const DELETE: APIRoute = async ({ params, request, cookies, url }) => {
	const auth = await verifyActaRequest(request, cookies);
	if (!auth.valid) {
		return json({ error: 'No autenticado' }, 401);
	}

	const id = params.id ?? '';
	if (!id) return json({ error: 'ID inválido' }, 400);

	const liveOnly = url.searchParams.get('liveOnly') === '1';
	const webOnly = url.searchParams.get('webOnly') === '1';

	let meta: {
		pwaMatchId?: number | null;
		round?: string | number;
		homeTeam?: string;
		awayTeam?: string;
	} = {};
	try {
		meta = (await request.json()) as typeof meta;
	} catch {
		// body is optional on DELETE
	}

	await ensureActaTables();
	const db = getDb();
	const existing = (await db
		.prepare('SELECT match_id, locked FROM acta_games WHERE id = ?')
		.bind(id)
		.first()) as unknown as { match_id: number | null; locked: number } | null;

	if (!liveOnly && !webOnly && auth.user.role !== 'admin') {
		return json({ error: 'Sin permiso' }, 403);
	}
	if ((liveOnly || webOnly) && existing?.locked && auth.user.role !== 'admin') {
		return json({ error: 'Solo el administrador puede modificar un acta bloqueada' }, 403);
	}

	if (!webOnly) {
		await db.prepare('DELETE FROM acta_games WHERE id = ?').bind(id).run();
	}

	let matchId = existing?.match_id ?? (meta.pwaMatchId ? Number(meta.pwaMatchId) : null);
	if (!matchId && id.startsWith('m')) {
		const parsed = Number.parseInt(id.slice(1), 10);
		if (Number.isInteger(parsed) && parsed > 0) matchId = parsed;
	}
	if (matchId || (meta.round && meta.homeTeam && meta.awayTeam)) {
		await applyActaSync({
			mode: 'reset',
			matchId: matchId ?? null,
			week: meta.round ? Number.parseInt(String(meta.round), 10) : null,
			homeTeam: meta.homeTeam,
			awayTeam: meta.awayTeam,
			homeScore: 0,
			awayScore: 0,
		});
	}

	return json({ ok: true, webCleared: webOnly });
};
