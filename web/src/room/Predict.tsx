import { useState } from 'react';
import type { Bet, Lobby, TeamIndex } from '../../../shared/types.ts';
import { payout, STAKES } from '../../../server/core/bets.ts';
import { teamOf } from '../../../server/core/lobby.ts';
import { api, attempt, useApi, useNow, whole } from '../lib.ts';
import { useMe, useStore } from '../store.ts';
import { Avatar, Button } from '../ui.tsx';

/** Made-up points on who wins. People in the game only see who believes in them. */
export function PredictionPanel({ lobby, names }: { lobby: Lobby; names: [string, string] }) {
  const me = useMe();
  const { until = 0, chance = 0.5, bets = [] } = useStore((s) => s.predictions[lobby.matchId ?? -1]) ?? {};
  const now = useNow(until > Date.now() - 60_000, 500);
  const left = Math.max(0, Math.ceil((until - now) / 1000));
  const playing = teamOf(lobby, me.id) !== null;
  const canPredict = left > 0 && !playing;
  const mine = bets.find((bet) => bet.playerId === me.id);
  const [changing, setChanging] = useState(false);
  if (!canPredict && bets.length === 0) return null;

  return (
    <section className="predict">
      <header>
        <h2>{playing ? 'Who they believe in' : canPredict ? 'Who wins?' : 'Predictions'}</h2>
        {canPredict && <p className="num muted">Closes in {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}</p>}
      </header>
      {canPredict && (!mine || changing) ? (
        <Picker key={lobby.matchId} lobby={lobby} names={names} chances={[chance, 1 - chance]} mine={mine} onDone={() => setChanging(false)} />
      ) : mine && (
        <p className="predict-mine">
          <strong>{whole(mine.stake)} on {names[mine.team]}</strong>, {whole(mine.pays)} back if they win
          {canPredict && <button type="button" className="text-button" onClick={() => setChanging(true)}>Change it</button>}
        </p>
      )}
      {bets.length > 0 && (
        <div className="predict-backers">
          {([0, 1] as TeamIndex[]).map((team) => <Backers key={team} team={team} bets={bets.filter((bet) => bet.team === team)} />)}
        </div>
      )}
    </section>
  );
}

function Picker({ lobby, names, chances, mine, onDone }: { lobby: Lobby; names: [string, string]; chances: [number, number]; mine: Bet | undefined; onDone: () => void }) {
  const { data } = useApi<{ mine: { points: number; free: number } }>('/predictions', lobby.matchId, mine?.stake);
  const [team, setTeam] = useState<TeamIndex | null>(mine?.team ?? null);
  const [stake, setStake] = useState<number | 'all'>(100);
  // What's on this game already can be used again.
  const free = (data?.mine.free ?? 0) + (mine?.stake ?? 0);
  const amount = stake === 'all' ? free : stake;
  const place = async () => {
    if (await attempt(api(`/matches/${lobby.matchId}/bet`, { body: { team, stake: amount } }))) onDone();
  };
  return (
    <>
      <div className="predict-teams">
        {([0, 1] as TeamIndex[]).map((t) => (
          <button key={t} type="button" className={`t${t}`} aria-pressed={team === t} onClick={() => setTeam(t)}>
            <span className="slab-name">{names[t]}</span>
            <span className="num">pays {(1 / chances[t]).toFixed(1)}×</span>
          </button>
        ))}
      </div>
      <div className="segmented" role="radiogroup" aria-label="How many points">
        {[...STAKES, 'all' as const].map((value) => (
          <button key={value} type="button" role="radio" aria-checked={stake === value} disabled={value !== 'all' && value > free} onClick={() => setStake(value)}>
            {value === 'all' ? 'All' : value}
          </button>
        ))}
      </div>
      <Button tone="primary" className="btn-big" disabled={team === null || !data || amount === 0 || amount > free} onClick={place}>
        {team === null ? 'Pick a team' : `${whole(amount)} on ${names[team]}, ${whole(payout(amount, chances[team]))} back`}
      </Button>
      {data && <p className="muted">You have {whole(free)} made-up points.</p>}
    </>
  );
}

function Backers({ team, bets }: { team: TeamIndex; bets: Bet[] }) {
  const players = useStore((s) => s.players);
  const total = bets.reduce((sum, bet) => sum + bet.stake, 0);
  const names = bets.map((bet) => `${players.get(bet.playerId)?.name} ${whole(bet.stake)}`).join(', ');
  return (
    <div className={`predict-side side-${team}`} title={names} aria-label={names || 'Nobody'}>
      {bets.length > 0 && <span className="voters">{bets.slice(0, 6).map((bet) => players.get(bet.playerId)).map((p) => p && <Avatar key={p.id} player={p} size={26} />)}</span>}
      <span className="num">{total > 0 ? whole(total) : 'Nobody yet'}</span>
    </div>
  );
}
