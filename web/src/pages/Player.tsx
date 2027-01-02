import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router';
import { plays } from '../../../server/core/lobby.ts';
import type { AgentTally, PlayerCard, Profile, ProfileMate, Role } from '../../../shared/types.ts';
import { EloChart } from '../EloChart.tsx';
import { api, attempt, fixed, percent, useApi, useTitle } from '../lib.ts';
import { useBoot, useGameArt, usePlayer, useStore } from '../store.ts';
import { AgentArt, AgentIcon, Avatar, BigName, Button, ConfirmButton, Form, Notice, RankIcon, ROLES } from '../ui.tsx';
import { MatchList } from './Matches.tsx';
import { RiotForm } from './Onboarding.tsx';

export function PlayerPage() {
  const { id } = useParams();
  const { me, statsEnabled } = useBoot();
  const change = useStore((s) => s.match?.seq);
  // The live card, so edits to your own profile show up at once.
  const card = useStore((s) => s.players.get(id!));
  const { data: profile, error } = useApi<Profile>(`/players/${id}`, change, card);
  const [prefer, avoid] = [usePlayer(card?.prefer), usePlayer(card?.avoid)];
  useTitle(card?.name ?? 'Player');
  if (error) return <Notice title="No such player" action={<Link className="btn btn-primary" to="/ladder">Back to the ladder</Link>}>{error}</Notice>;
  if (!profile || !card) return <div className="page" />;
  const { history, maps, agents, played } = profile;
  const extra = card.roles.filter((role) => role !== card.position);
  const isMe = card.id === me.id;
  const compare = (isMe || plays(card)) && <Link className="btn" to={isMe ? '/versus' : `/versus/${me.id}/${card.id}`}>{isMe ? 'Compare with someone' : 'Compare with you'}</Link>;
  const tracker = card.riot && `https://tracker.gg/valorant/profile/riot/${encodeURIComponent(card.riot.handle)}/overview`;

  return (
    <div className="player-page">
      <header className="player-hero">
        <AgentArt agent={card.agent} />
        <div className="player-hero-body">
          <BigName as="h1" name={card.name} min={40} />
          {card.position && <p className="player-position">{card.position}{extra.length > 0 && <small>also plays {extra.join(', ')}</small>}</p>}
          <p className="player-elo num">{card.elo} <small>Elo</small></p>
          <p className="player-facts">
            {profile.rank && <span>#{profile.rank} all time</span>}
            <span>{card.wins}W {card.losses}L</span>
            {card.mvps > 0 && <span>{card.mvps} {card.mvps === 1 ? 'MVP' : 'MVPs'}</span>}
            {card.streak >= 3 && <span>{card.streak} wins in a row</span>}
            {card.streak <= -3 && <span>{-card.streak} losses in a row</span>}
            {prefer && <span>Prefers <Link to={`/players/${prefer.id}`}>{prefer.name}</Link></span>}
            {avoid && <span>Avoids <Link to={`/players/${avoid.id}`}>{avoid.name}</Link></span>}
          </p>
          {card.riot ? (
            <p className="player-riot">
              <RankIcon player={card} size={40} />
              <span><strong>{card.riot.tierName}</strong> {card.riot.tier > 0 && `${card.riot.rr} RR`}<br /><span className="muted">{card.riot.handle}, peak {card.riot.peakTierName}</span></span>
              {statsEnabled && <RefreshButton key={card.id} id={card.id} />}
              <a className="btn" href={tracker!} target="_blank" rel="noreferrer">tracker.gg</a>
              {compare}
            </p>
          ) : (
            <p className="player-riot muted">No Riot ID linked. {compare}</p>
          )}
        </div>
      </header>

      <div className="page">
        {isMe && <EditProfile card={card} />}
        <div className="player-columns">
          <AgentTable
            title={played?.queue === 'unrated' ? 'Unrated agents' : 'Ranked agents'}
            note={played ? (played.act ? `${played.act}, ${played.games} games` : `Last ${played.games} games`) : ''}
            agents={played?.agents ?? []}
            empty={card.riot ? 'Nothing here yet. New accounts take a minute to look up.' : 'Shows up once a Riot ID is linked.'}
          />
          <AgentTable title="10-man agents" note="All time" agents={agents} empty="Shows up once a 10-man has a scoreboard." />
        </div>
        {history.length === 0 ? (
          <p className="empty">{isMe ? "You haven't" : `${card.name} hasn't`} played a 10-man yet.</p>
        ) : (
          <>
            <section>
              <header className="section-head"><h2>Elo</h2><p className="muted">Last 5 <Form results={card.form} /></p></header>
              <EloChart history={history} />
            </section>
            <div className="player-columns">
              <section>
                <header className="section-head"><h2>Maps</h2></header>
                <ul className="map-rates">
                  {maps.map((m) => (
                    <li key={m.map}>
                      <span>{m.map}</span>
                      <span className="rate-track"><span style={{ width: `${(m.wins / m.games) * 100}%` }} /></span>
                      <span className="num">{percent(m.wins, m.games)}</span>
                      <span className="num muted">{m.wins}W {m.games - m.wins}L</span>
                    </li>
                  ))}
                </ul>
              </section>
              <div className="player-mates">
                <Mates title="Wins most with" people={profile.bestWith} />
                <Mates title="Loses most to" people={profile.worstAgainst} against />
              </div>
            </div>
            <section>
              <header className="section-head"><h2>Recent games</h2></header>
              <MatchList matches={profile.matches} viewer={card.id} />
            </section>
          </>
        )}
        {me.admin && <SeedForm card={card} />}
      </div>
    </div>
  );
}

/** Rank, agents and map records look after themselves twice a day. This is for right after a good session. */
function RefreshButton({ id }: { id: string }) {
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    setBusy(true);
    const done = await attempt(api(`/players/${id}/refresh`, { method: 'POST' }));
    setBusy(false);
    if (done) useStore.getState().say('Rank, agents and map records are up to date.');
  };
  return <Button className="player-refresh" disabled={busy} onClick={refresh}>{busy ? 'Refreshing…' : 'Refresh'}</Button>;
}

function AgentTable({ title, note, agents, empty }: { title: string; note: string; agents: AgentTally[]; empty: string }) {
  const art = useGameArt();
  return (
    <section>
      <header className="section-head"><h2>{title}</h2>{agents.length > 0 && <p className="muted">{note}</p>}</header>
      {agents.length === 0 ? <p className="muted">{empty}</p> : (
        <table className="table table-small">
          <thead><tr><th scope="col" className="left">Agent</th><th scope="col">Played</th><th scope="col">Won</th><th scope="col">ACS</th><th scope="col">K/D</th></tr></thead>
          <tbody>
            {agents.slice(0, 5).map((a) => (
              <tr key={a.agent}>
                <th scope="row" className="left"><span className="who"><AgentIcon agent={a.agent} />{art.agent(a.agent)?.name}</span></th>
                <td className="num">{a.games}</td><td className="num">{percent(a.wins, a.games)}</td><td className="num">{fixed(a.acs)}</td><td className="num">{fixed(a.kd, 2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Mates({ title, people, against = false }: { title: string; people: ProfileMate[]; against?: boolean }) {
  if (people.length === 0) return null;
  return (
    <section>
      <header className="section-head"><h2>{title}</h2></header>
      <ul className="mates">
        {people.map(({ player, games, wins }) => (
          <li key={player.id}>
            <Link className="who" to={`/players/${player.id}`}><Avatar player={player} size={34} /><strong>{player.name}</strong></Link>
            <span className="num">{against ? percent(games - wins, games) : percent(wins, games)}</span>
            <span className="num muted">{games} games</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What they play counts by itself. They can only add to it. */
function RolePicker({ card, onChange }: { card: PlayerCard; onChange: (added: Role[]) => void }) {
  const { playedRoles, roles, played } = card;
  const added = roles.filter((role) => !playedRoles.includes(role));
  const others = ROLES.filter((role) => !playedRoles.includes(role));
  const source = played ? `${played.queue} games` : '10-mans';
  return (
    <>
      {playedRoles.length > 0 ? (
        <p><strong>{playedRoles.join(', ')}</strong>, from your {source}.{others.length > 0 && " Add any others you're happy to play."}</p>
      ) : (
        <p>{card.riot ? 'Nothing from your ranked games yet.' : 'These come from your ranked games once you link a Riot ID.'} Add any others you're happy to play.</p>
      )}
      <div className="chips" role="group" aria-label="Other roles you're happy to play">
        {others.map((role) => {
          const on = added.includes(role);
          return <button key={role} type="button" className="chip" aria-pressed={on} onClick={() => onChange(on ? added.filter((r) => r !== role) : [...added, role])}>{role}</button>;
        })}
      </div>
      <p className="muted">Auto-balance uses these so one team isn't left without a controller, for example.</p>
    </>
  );
}

function EditProfile({ card }: { card: PlayerCard }) {
  const { agents, statsEnabled } = useBoot();
  const load = useStore((s) => s.load);
  const players = useStore((s) => s.players);
  const others = [...players.values()].filter((p) => p.id !== card.id && plays(p)).sort((a, b) => a.name.localeCompare(b.name));
  const choices = (kind: 'prefer' | 'avoid') => {
    const chosen = players.get(card[kind] ?? '');
    const list = chosen && !others.includes(chosen) ? [chosen, ...others] : others;
    return list.filter((p) => p.id !== card[kind === 'prefer' ? 'avoid' : 'prefer']);
  };
  const save = (change: { roles?: Role[]; agent?: string | null; prefer?: string | null; avoid?: string | null; pings?: boolean }) => attempt(api('/me', { method: 'PATCH', body: change }));
  const signOut = async () => {
    await fetch('/auth/logout', { method: 'POST' });
    location.href = '/';
  };
  return (
    <details className="edit" open={!card.riot && statsEnabled}>
      <summary>Edit your profile</summary>
      <div className="edit-body">
        <div>
          <h3>Roles</h3>
          <RolePicker card={card} onChange={(roles) => save({ roles })} />
        </div>
        <div>
          <h3><label htmlFor="agent">Agent on your card</label></h3>
          <select id="agent" value={(card.agentChosen && card.agent) || ''} onChange={(e) => save({ agent: e.target.value || null })}>
            <option value="">Whoever I play most this act</option>
            {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </select>
        </div>
        <div>
          <div className="wishes">
            {(['prefer', 'avoid'] as const).map((kind) => (
              <div key={kind}>
                <h3><label htmlFor={kind}>{kind === 'prefer' ? 'Prefer on your team' : 'Avoid on your team'}</label></h3>
                <select id={kind} value={card[kind] ?? ''} onChange={(e) => save({ [kind]: e.target.value || null })}>
                  <option value="">Nobody</option>
                  {choices(kind).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </div>
            ))}
          </div>
          <p className="muted">People are listed once they link a Riot ID or play a 10-man. Auto-balance follows these when the teams stay about as even. Captains see them in the draft, and so does everyone else.</p>
        </div>
        <div>
          <h3>Discord</h3>
          <button type="button" className="chip" aria-pressed={card.pings} onClick={() => save({ pings: !card.pings })}>Tag me when a lobby opens or needs players</button>
        </div>
        {statsEnabled && (
          <div>
            <h3>Riot account</h3>
            {card.riot ? (
              <p className="actions"><span>{card.riot.handle}</span><ConfirmButton confirm="Sure? Unlink it" onConfirm={() => attempt(api('/me/riot', { method: 'DELETE' }))}>Unlink</ConfirmButton></p>
            ) : (
              <RiotForm submit="Link account" onLinked={load} />
            )}
          </div>
        )}
        <div><Button onClick={signOut}>Sign out</Button></div>
      </div>
    </details>
  );
}

function SeedForm({ card }: { card: PlayerCard }) {
  const [seed, setSeed] = useState('');
  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (await attempt(api(`/admin/players/${card.id}/seed`, { body: { seed: Number(seed) } }))) {
      setSeed('');
      useStore.getState().say(`${card.name}'s starting Elo is set, and every game since has been worked out again.`);
    }
  };
  return (
    <details className="edit">
      <summary>Admin: change starting Elo</summary>
      <form className="edit-body riot-row" onSubmit={send}>
        <input aria-label="Starting Elo" inputMode="numeric" placeholder="1000" value={seed} onChange={(e) => setSeed(e.target.value)} />
        <Button type="submit">Set and replay games</Button>
      </form>
    </details>
  );
}
