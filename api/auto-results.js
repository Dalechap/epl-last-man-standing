import { neon } from '@neondatabase/serverless';

const sql = neon(process.env.DATABASE_URL);

function outcomeSurvives(outcome) {
  return outcome === 'win' || outcome === 'zero-away';
}

export default async function handler(req, res) {
  try {
    if (req.method !== 'POST' && req.method !== 'GET') {
      return res.status(405).json({
        error: 'Method not allowed'
      });
    }

        const cronSecret = process.env.CRON_SECRET;

    if (
      !cronSecret ||
      req.headers.authorization !== `Bearer ${cronSecret}`
    ) {
      return res.status(401).json({
        error: 'Unauthorized'
      });
    }
    const rows = await sql`
      SELECT state
      FROM competition_state
      WHERE id = 1
    `;

    if (!rows.length) {
      return res.status(404).json({
        error: 'Competition state not found'
      });
    }

    const state = rows[0].state;

    if (!state) {
      return res.status(200).json({
        ok: true,
        changed: false,
        message: 'No competition state'
      });
    }

    if (state.roundProcessed) {
      return res.status(200).json({
        ok: true,
        changed: false,
        message: 'Round already processed'
      });
    }

    let changed = false;

// Recover missing or invalid selection deadline.
if (
  !state.deadline ||
  !Number.isFinite(new Date(state.deadline).getTime())
) {
  const recoveryApiKey =
    process.env.FOOTBALL_DATA_API_KEY;

  if (!recoveryApiKey) {
    throw new Error('Football API key is missing');
  }

  const recoveryResponse = await fetch(
    `https://api.football-data.org/v4/competitions/PL/matches?season=2026&matchday=${state.round}`,
    {
      headers: {
        'X-Auth-Token': recoveryApiKey
      }
    }
  );

  if (!recoveryResponse.ok) {
    throw new Error('Deadline recovery failed');
  }

  const recoveryData = await recoveryResponse.json();
  const matches = recoveryData.matches || [];

  const kickoffTimes = matches.map(
    match => new Date(match.utcDate).getTime()
  );

  if (
    !matches.length ||
    !kickoffTimes.every(Number.isFinite)
  ) {
    throw new Error('No valid fixture schedule available');
  }

  const recoveredDeadline =
    new Date(Math.min(...kickoffTimes)).toISOString();

  const recoveredRows = await sql`
    UPDATE competition_state
    SET state = jsonb_set(
      state,
      '{deadline}',
      to_jsonb(${recoveredDeadline}::text)
    ),
    updated_at = NOW()
    WHERE id = 1
      AND state->>'round' = ${String(state.round)}
      AND state->>'startRound' IS NOT DISTINCT FROM
        ${state.startRound == null ? null : String(state.startRound)}::text
      AND state->>'deadline' IS NOT DISTINCT FROM
        ${state.deadline == null ? null : String(state.deadline)}::text
      AND COALESCE(
        (state->>'roundProcessed')::boolean,
        false
      ) = false
    RETURNING state
  `;

  if (!recoveredRows.length) {
    return res.status(200).json({
      ok: true,
      changed: false,
      message: 'Competition changed during recovery'
    });
  }

  Object.assign(state, recoveredRows[0].state);
  changed = true;

  console.log(
    'Recovered selection deadline:',
    state.deadline
  );
}
    
    /*
      IMPORTANT:
      Close the deadline on the server if kickoff
      has already passed. This means automatic
      processing does not depend on somebody
      having the app open at kickoff.
    */
    if (!state.deadlinePassed && state.deadline) {
      const deadlineTime =
        new Date(state.deadline).getTime();

      if (
        Number.isFinite(deadlineTime) &&
        Date.now() >= deadlineTime
      ) {
        state.deadlinePassed = true;

        changed = true;
      }
    }

    /*
      If the deadline still has not passed,
      save any deadline-related change and stop.
    */
    if (!state.deadlinePassed) {
      if (changed) {
        await sql`
          UPDATE competition_state
          SET state = ${state},
              updated_at = NOW()
          WHERE id = 1
        `;
      }


      
      return res.status(200).json({
        ok: true,
        changed,
        message: 'Deadline has not passed'
      });
    }

    if (
  Number(state.round) === Number(state.startRound) &&
  state.participationFinalised !== true
) {
  state.registrationClosed = true;

  state.players = state.players.filter(
    player => Boolean(player.picks?.[state.startRound])
  );

  state.participationFinalised = true;

  await sql`
    UPDATE competition_state
    SET state = ${state},
        updated_at = NOW()
    WHERE id = 1
  `;

  changed = true;
}

if (state.players.length === 0) {
  return res.status(200).json({
    ok: true,
    changed,
    message: 'No players entered the competition'
  });
}

    const apiKey =
      process.env.FOOTBALL_DATA_API_KEY;

    if (!apiKey) {
      return res.status(500).json({
        error: 'Football API key is not configured'
      });
    }

    const response = await fetch(
      `https://api.football-data.org/v4/competitions/PL/matches?season=2026&matchday=${state.round}`,
      {
        headers: {
          'X-Auth-Token': apiKey
        }
      }
    );

    if (!response.ok) {
      throw new Error(
        `Football API error: ${response.status}`
      );
    }

    const data = await response.json();
    const matches = data.matches || [];

    state.results = state.results || {};

    const active =
      state.players.filter(p => p.alive);

    const pickedTeams = [
      ...new Set(
        active
          .map(p => p.picks?.[state.round])
          .filter(Boolean)
      )
    ];

    for (const team of pickedTeams) {
      const match = matches.find(
        m =>
          m.homeTeam?.name === team ||
          m.awayTeam?.name === team
      );

      if (!match || match.status !== 'FINISHED') {
        continue;
      }

      const home =
        match.score?.fullTime?.home;

      const away =
        match.score?.fullTime?.away;

      if (home == null || away == null) {
        continue;
      }

      let result;

      if (home === 0 && away === 0) {
        result =
          match.awayTeam.name === team
            ? 'zero-away'
            : 'zero-home';

      } else if (home === away) {
        result = 'score-draw';

      } else {
        const winner =
          home > away
            ? match.homeTeam.name
            : match.awayTeam.name;

        result =
          winner === team
            ? 'win'
            : 'loss';
      }

      if (state.results[team] !== result) {
        state.results[team] = result;
        changed = true;
      }
    }

    const allPickedMatchesFinished =
      pickedTeams.every(team => {
        const match = matches.find(
          m =>
            m.homeTeam?.name === team ||
            m.awayTeam?.name === team
        );

        return (
          match &&
          match.status === 'FINISHED'
        );
      });

    if (allPickedMatchesFinished) {
      const wouldEliminate = [];

      for (const player of active) {
        const pick =
          player.picks?.[state.round];

        if (
          !pick ||
          !outcomeSurvives(
            state.results[pick]
          )
        ) {
          wouldEliminate.push(player);
        }
      }

      state.processSnapshot = {
        alive: Object.fromEntries(
          state.players.map(
            p => [p.name, p.alive]
          )
        ),

        eliminatedRound:
          Object.fromEntries(
            state.players.map(
              p => [
                p.name,
                p.eliminatedRound || null
              ]
            )
          ),

        results: {
          ...state.results
        }
      };

      /*
        Special LMS rule:
        if every remaining player fails,
        everybody stays alive.
      */
      if (
        wouldEliminate.length !== active.length ||
        active.length === 0
      ) {
        for (const player of wouldEliminate) {
          player.alive = false;
          player.eliminatedRound =
            state.round;
        }
      }

state.roundProcessed = true;
changed = true;

// Save the completed Matchweek before doing anything else.
// This protects the results and eliminations if loading
// the next Matchweek fails.
await sql`
  UPDATE competition_state
  SET state = ${state},
      updated_at = NOW()
  WHERE id = 1
`;

// Send Matchweek completion or winner notification
// before advancing to the next Matchweek.
try {
  const notificationResponse = await fetch(
    'https://lastmanstandingsports.com/api/notifications',
    {
      method: 'POST'
    }
  );

  if (!notificationResponse.ok) {
    console.error(
      'Matchweek completion notification returned:',
      notificationResponse.status
    );
  }
} catch (error) {
  console.error(
    'Matchweek completion notification trigger failed:',
    error
  );
}

      
// Stop here if processing has produced a winner
const survivors = state.players.filter(
  player => player.alive
);

if (survivors.length === 1) {
  return res.status(200).json({
    ok: true,
    changed: true,
    deadlinePassed: true,
    roundProcessed: true,
    winner: survivors[0].name
  });
}

// Automatically prepare the next Matchweek
const nextRound = Number(state.round) + 1;

  let openedNextMatchweek = false;

try {
  const nextResponse = await fetch(
    `https://api.football-data.org/v4/competitions/PL/matches?season=2026&matchday=${nextRound}`,
    {
      headers: {
        'X-Auth-Token': apiKey
      }
    }
  );

  if (nextResponse.ok) {
    const nextData = await nextResponse.json();
    const nextMatches = nextData.matches || [];

    if (nextMatches.length) {
      state.round = nextRound;

      state.fixtures = nextMatches.map(match => ({
        home: match.homeTeam.name,
        away: match.awayTeam.name,
        kickoff: match.utcDate
      }));

      const kickoffTimes = state.fixtures
        .map(f => new Date(f.kickoff).getTime())
        .filter(Number.isFinite);

      state.deadline = kickoffTimes.length
        ? new Date(Math.min(...kickoffTimes)).toISOString()
        : null;

state.deadlinePassed = false;
state.roundProcessed = false;
state.results = {};
state.processSnapshot = null;
openedNextMatchweek = true;
    }
  }
} catch (error) {
  console.error(
    'Could not automatically load next Matchweek:',
    error
  );
}

}
    if (changed) {
      await sql`
        UPDATE competition_state
        SET state = ${state},
            updated_at = NOW()
        WHERE id = 1
      `;
    }
    if (openedNextMatchweek) {
      try {
        await fetch(
          'https://lastmanstandingsports.com/api/notifications?event=new-matchweek',
          {
            method: 'POST'
          }
        );
      } catch (error) {
        console.error(
          'New Matchweek notification trigger failed:',
          error
        );
      }
    }
    return res.status(200).json({
      ok: true,
      changed,
      deadlinePassed:
        state.deadlinePassed === true,
      roundProcessed:
        state.roundProcessed === true
    });

  } catch (error) {
    console.error(error);

    return res.status(500).json({
      error: error.message
    });
  }
}
