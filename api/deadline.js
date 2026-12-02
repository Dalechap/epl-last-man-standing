import { neon } from '@neondatabase/serverless';

const sql = neon(process.env.DATABASE_URL);

export default async function handler(req, res) {
  try {
    if (req.method !== 'POST') {
      return res.status(405).json({
        error: 'Method not allowed'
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

    if (!state.deadline) {
      return res.status(200).json({
        ok: true,
        changed: false
      });
    }

    const deadlineTime =
      new Date(state.deadline).getTime();

    if (
      !Number.isFinite(deadlineTime) ||
      Date.now() < deadlineTime
    ) {
      return res.status(200).json({
        ok: true,
        changed: false
      });
    }

   const updatedRows = await sql`
  UPDATE competition_state
  SET state =
    state || jsonb_build_object(
      'deadlinePassed', true
    ) ||
    CASE
      WHEN state->>'round' = state->>'startRound'
      THEN jsonb_build_object(
        'registrationClosed', true,
        'participationFinalised', true,
        'players',
        COALESCE(
          (
            SELECT jsonb_agg(player ORDER BY ord)
            FROM jsonb_array_elements(state->'players')
              WITH ORDINALITY AS p(player, ord)
            WHERE NULLIF(
              player->'picks'->>(state->>'startRound'),
              ''
            ) IS NOT NULL
          ),
          '[]'::jsonb
        )
      )
      ELSE '{}'::jsonb
    END,
    updated_at = NOW()
  WHERE id = 1
    AND state->>'round' = ${String(state.round)}
    AND state->>'deadline' = ${state.deadline}
    AND (state->>'deadline')::timestamptz <= NOW()
    AND COALESCE(
      (state->>'roundProcessed')::boolean, false
    ) = false
    AND (
      COALESCE(
        (state->>'deadlinePassed')::boolean, false
      ) = false
      OR (
        state->>'round' = state->>'startRound'
        AND COALESCE(
          (state->>'participationFinalised')::boolean,
          false
        ) = false
      )
    )
  RETURNING id
`;

    return res.status(200).json({
      ok: true,
      changed: updatedRows.length > 0
    });

  } catch (error) {
    console.error(error);

    return res.status(500).json({
      error: error.message
    });
  }
}
