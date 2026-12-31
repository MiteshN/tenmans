# Tenmans

A website and Discord bot for Valorant 10-mans with friends. Open a lobby, draft or auto-balance teams, ban maps, play, and the result lands on an Elo ladder.

## Try it

```
npm install
npm run build
npm run demo
```

Open http://localhost:4710. The demo has made-up friends who join, pick and vote, and needs no accounts or keys.

With a HenrikDev key as `HENRIK_API_KEY` in `.env`, Riot IDs you type into the demo are looked up for real. The friends and their games stay made up.

To show it to someone on the same Wi-Fi, run `npm run demo:lan` instead. It prints a link for them. Anyone on your network can open it while it runs, but it only holds made-up data.

## What it does

- **Lobbies** on the website and in Discord at the same time. Join, pick and ban from either one.
- **Captains draft** in snake order, or **auto-balance**, where everyone votes between three fair splits.
- **Prefer and avoid**: everyone can name one person they'd like on their team and one they wouldn't. See below.
- **What people play**: their top agents and position this act, from Valorant itself, next to what they play in 10-mans. Hover or tap a player in the lobby, the vote or the draft to see it.
- **One map, best of 3 or best of 5.** Teams stay the same for the whole series.
- **Map bans and picks** from the live competitive map pool, then a side pick.
- **Voice**: when a game starts, both teams move to their own channel. Afterwards everyone moves back.
- **Results** are found in the players' custom match history, with full scoreboards. Scores can also be entered by hand, and the other team confirms them.
- **Ladder** for this act, any past act and all time.

### Discord commands

| Command | What it does |
| --- | --- |
| `/tenmans` | Opens a lobby in this channel, with a choice of teams and length |
| `/link` | Links your Riot ID |
| `/rank` | Shows someone's Elo |
| `/ladder` | Shows the top 10 |

### How a series works

- **Best of 3:** ban, ban, pick, pick, ban, ban. The map that's left is the decider.
- **Best of 5:** ban, ban, then four picks. The map that's left is the decider.
- Whoever didn't pick a map chooses the side on it. The second captain chooses on the decider.
- The next map starts when a result comes in. The series ends once a team has won enough maps.
- Every map counts for Elo as its own game. If a series gets cancelled, the maps already played still count.

### Prefer and avoid

Auto-balance looks for the fairest split first. Any split within 15 Elo of it counts as about as fair, which moves the odds by about 2%. Among those, the ones that follow the most prefer and avoid picks go first. In a draft they only inform the captains. Everyone can see everyone's picks.

### Agents, position and picture

Twice a day the site looks up what each linked player has played in ranked this act, or in unrated if they never play ranked. With fewer than five games in the act, it uses their latest games instead. Their most played agent becomes their picture, unless they chose one, and the role they play most is shown under their name. HenrikDev allows 30 requests a minute and some lookups count for several, so players take turns, one every 30 seconds.

### How Elo works

- You start from your Valorant rank: Gold 1 is about 1060, Immortal 1 about 1540.
- A win against a stronger team is worth more. Your first eight games count for half again as much.
- Playing better than your teammates earns up to 35% more on a win, or loses up to 35% less on a loss. Winners always gain and losers always lose.
- Voiding or correcting a match works out every later game again.

## Set it up

### 1. Discord

1. Make an application at https://discord.com/developers/applications.
2. **OAuth2**: copy the client ID and secret, and add the redirect `https://tenmans.mugetsu.xyz/auth/callback`.
3. **Bot**: copy the token. It needs no privileged intents.
4. Invite it, with your client ID in this link:
   `https://discord.com/oauth2/authorize?client_id=CLIENT_ID&scope=bot+applications.commands&permissions=17910800`

The permissions are: view channels, send messages, embed links, read message history, connect, move members, manage channels.

### 2. Valorant stats

Get a free key from https://api.henrikdev.xyz/dashboard/. This API is unofficial, so it can go down. Everything except ranks and automatic results works without it.

### 3. TrueNAS

1. Make `/mnt/Pool2/apps/tenmans/data`, and give user 568 write access.
2. Fill in `.env.example` and save it as `/mnt/Pool2/apps/tenmans/.env`.
3. Install `compose.yaml` with **Apps > Discover Apps > Install via YAML**.
4. In your Cloudflare Tunnel, point `tenmans.mugetsu.xyz` at `http://NAS_IP:30890`.

To update, pull the image and restart the app.

### Try it with pretend players

`npm run start:test` runs the real site and bot from your `.env`, but pretend players fill the lobby, draft, vote and finish each game in about a minute. Real people can join too, and get moved between voice channels like on a normal night. It keeps its own data in `data/test`, so nothing reaches your real ladder. Stop the normal one first, because both use the same bot.

## Working on it

Node 26 runs the TypeScript directly. `server/core` holds the rules (Elo, balancing, lobby steps) with no outside dependencies. The website and the bot both go through `server/app.ts`. Matches, ratings and Riot accounts are stored per game, so another game can be added next to Valorant.

`npm test`, `npm run typecheck`, and `npm run dev:web` with the demo running for live reload.

Tenmans isn't endorsed by Riot Games. Valorant and its artwork belong to Riot Games.
