import type { APIRoute } from 'astro';
import { verifyActaRequest } from '../../../lib/acta-auth';
import { ensureActaTables } from '../../../lib/acta-sync';
import { getDb } from '../../../lib/runtime';

export const prerender = false;

const DEFAULT_TEAM_COLORS = [
	'#2e7d32',
	'#1e88e5',
	'#e53935',
	'#78909c',
	'#8e24aa',
	'#fb8c00',
	'#d81b60',
	'#6d4c41',
	'#00897b',
	'#3949ab',
];

const DEFAULT_OFFICIALS = [
	{ id: 'r1', name: 'Árbitro 1', kind: 'referee' },
	{ id: 'r2', name: 'Árbitro 2', kind: 'referee' },
	{ id: 'r3', name: 'Árbitro 3', kind: 'referee' },
	{ id: 'm1', name: 'Oficial de mesa 1', kind: 'table' },
	{ id: 'm2', name: 'Oficial de mesa 2', kind: 'table' },
	{ id: 'm3', name: 'Oficial de mesa 3', kind: 'table' },
];

interface SavedActaTeam {
	id: string;
	name: string;
	short_name?: string;
	logo_url?: string | null;
	color?: string;
	coach?: string;
	players?: string;
}

interface SavedActaGame {
	id: string;
	home: string;
	away: string;
	round?: string;
	num?: string;
	date?: string;
	venue?: string;
	pwaMatchId?: number | null;
}

interface SavedActaLeague {
	comp?: string;
	cat?: string;
	teams?: SavedActaTeam[];
	officials?: { id: string; name: string; kind: string }[];
	games?: SavedActaGame[];
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
	});
}

export const GET: APIRoute = async ({ request, cookies }) => {
	const auth = await verifyActaRequest(request, cookies);
	if (!auth.valid) {
		return json({ error: 'No autenticado' }, 401);
	}

	await ensureActaTables();
	const db = getDb();

	const [savedRow, teamsRes, playersRes, matchesRes] = await Promise.all([
		db.prepare('SELECT data FROM acta_league WHERE id = 1').first() as Promise<{
			data: string;
		} | null>,
		db.prepare('SELECT id, name, short_name, logo_url FROM teams ORDER BY id ASC').all(),
		db
			.prepare(
				`SELECT id, team_id, name, number
				 FROM players
				 ORDER BY team_id ASC,
				          CASE WHEN number IS NULL OR number = '' THEN 1 ELSE 0 END,
				          CAST(number AS INTEGER) ASC,
				          name ASC`,
			)
			.all(),
		db
			.prepare(
				`SELECT m.id, m.week, m.date, m.time, m.home_team_id, m.away_team_id, m.status,
				        COALESCE(v.name, 'Por determinar') AS venue_name
				 FROM matches m
				 LEFT JOIN venues v ON v.id = m.venue_id
				 ORDER BY m.week ASC, m.date ASC, (m.time IS NULL), m.time ASC, m.id ASC`,
			)
			.all(),
	]);

	let saved: SavedActaLeague = {};
	if (savedRow?.data) {
		try {
			saved = JSON.parse(savedRow.data) as SavedActaLeague;
		} catch {
			saved = {};
		}
	}

	const dbTeams = teamsRes.results as { id: number; name: string; short_name: string; logo_url: string | null }[];
	const dbPlayers = playersRes.results as {
		id: number;
		team_id: number;
		name: string;
		number: string | null;
	}[];
	const dbMatches = matchesRes.results as {
		id: number;
		week: number;
		date: string;
		time: string | null;
		home_team_id: number;
		away_team_id: number;
		status: string;
		venue_name: string;
	}[];

	const savedTeamsByName = new Map<string, SavedActaTeam>();
	const savedTeamsById = new Map<string, SavedActaTeam>();
	for (const t of saved.teams ?? []) {
		savedTeamsById.set(t.id, t);
		savedTeamsByName.set(t.name.trim().toLowerCase(), t);
	}

	const playersByTeam = new Map<number, string[]>();
	for (const p of dbPlayers) {
		const list = playersByTeam.get(p.team_id) ?? [];
		const dorsal = (p.number ?? '').trim() || '0';
		list.push(`${dorsal};${p.name}`);
		playersByTeam.set(p.team_id, list);
	}

	const mergedTeams: SavedActaTeam[] = dbTeams.map((t, idx) => {
		const canonicalId = `t${t.id}`;
		const prev =
			savedTeamsById.get(canonicalId) ?? savedTeamsByName.get(t.name.trim().toLowerCase());
		const rosterLines = playersByTeam.get(t.id) ?? [];
		return {
			id: canonicalId,
			name: t.name,
			short_name: t.short_name,
			logo_url: t.logo_url || prev?.logo_url || null,
			color: prev?.color || DEFAULT_TEAM_COLORS[idx % DEFAULT_TEAM_COLORS.length],
			coach: prev?.coach || '',
			players: rosterLines.length > 0 ? rosterLines.join('\n') : prev?.players || '',
		};
	});

	// Preserve any extra non-DB teams created manually in Acta
	const dbTeamIds = new Set(mergedTeams.map((t) => t.id));
	const dbTeamNames = new Set(mergedTeams.map((t) => t.name.trim().toLowerCase()));
	for (const st of saved.teams ?? []) {
		if (!dbTeamIds.has(st.id) && !dbTeamNames.has(st.name.trim().toLowerCase())) {
			mergedTeams.push(st);
		}
	}

	// Build official D1 matches list
	const dbMatchIds = new Set<number>();
	const mergedGames: SavedActaGame[] = dbMatches.map((m, idx) => {
		dbMatchIds.add(m.id);
		return {
			id: `m${m.id}`,
			home: `t${m.home_team_id}`,
			away: `t${m.away_team_id}`,
			round: String(m.week),
			num: String(idx + 1),
			date: m.date,
			venue: m.venue_name,
			pwaMatchId: m.id,
		};
	});

	// Keep any custom/friendly games created manually in Acta that aren't D1 matches
	for (const sg of saved.games ?? []) {
		if (sg.pwaMatchId && dbMatchIds.has(Number(sg.pwaMatchId))) continue;
		if (sg.id.startsWith('m') && dbMatchIds.has(Number(sg.id.slice(1)))) continue;
		mergedGames.push(sg);
	}

	return json({
		comp: saved.comp || 'Liga Elche Baloncesto',
		cat: saved.cat || 'Liga Local',
		teams: mergedTeams,
		officials:
			Array.isArray(saved.officials) && saved.officials.length > 0
				? saved.officials
				: DEFAULT_OFFICIALS,
		games: mergedGames,
	});
};

export const PUT: APIRoute = async ({ request, cookies }) => {
	const auth = await verifyActaRequest(request, cookies);
	if (!auth.valid) {
		return json({ error: 'No autenticado' }, 401);
	}
	if (auth.user.role !== 'admin') {
		return json({ error: 'Sin permiso' }, 403);
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return json({ error: 'JSON inválido' }, 400);
	}

	await ensureActaTables();
	const db = getDb();

	await db
		.prepare(
			`INSERT INTO acta_league (id, data, updated_at)
			 VALUES (1, ?, datetime('now'))
			 ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = datetime('now')`,
		)
		.bind(JSON.stringify(body))
		.run();

	return json({ ok: true });
};
