-- Micelio: partidas online 1 contra 1 sin SDK ni dependencia de pgcrypto.
-- Ejecuta este archivo en Supabase Dashboard > SQL Editor.
create table if not exists public.micelio_rooms (
  code text primary key check (code ~ '^[A-F0-9]{6}$'),
  status text not null default 'waiting' check (status in ('waiting', 'playing', 'finished')),
  players jsonb not null,
  board jsonb not null default '{}'::jsonb,
  spores jsonb not null default '{"1":5,"2":5}'::jsonb,
  last_tick timestamptz not null default now(),
  winner integer check (winner in (1, 2)),
  created_at timestamptz not null default now(),
  mode text not null default 'human' check (mode in ('human', 'ai')),
  invasions jsonb not null default '{}'::jsonb,
  ai_next_move_at timestamptz
);

alter table public.micelio_rooms add column if not exists mode text not null default 'human';
alter table public.micelio_rooms add column if not exists invasions jsonb not null default '{}'::jsonb;
alter table public.micelio_rooms add column if not exists ai_next_move_at timestamptz;
update public.micelio_rooms set ai_next_move_at = now() + interval '2 seconds' where mode = 'ai' and status = 'playing' and ai_next_move_at is null;

-- Las claves privadas no forman parte del estado público que reciben los clientes.
create table if not exists public.micelio_secrets (
  code text primary key references public.micelio_rooms(code) on delete cascade,
  key_one text not null,
  key_two text
);

alter table public.micelio_rooms enable row level security;
alter table public.micelio_secrets enable row level security;
drop policy if exists "Partidas públicas para Realtime" on public.micelio_rooms;
create policy "Partidas públicas para Realtime" on public.micelio_rooms for select to anon, authenticated using (true);
revoke all on public.micelio_rooms from anon, authenticated;
grant select on public.micelio_rooms to anon, authenticated;
revoke all on public.micelio_secrets from anon, authenticated;

-- Publicar cambios del estado de la partida; los secretos se quedan fuera de Realtime.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'micelio_rooms'
  ) then
    alter publication supabase_realtime add table public.micelio_rooms;
  end if;
end
$$;

create or replace function public.micelio_public_state(p_code text)
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'code', r.code,
    'status', r.status,
    'mode', r.mode,
    'players', r.players,
    'board', r.board,
    'invasions', r.invasions,
    'ai_next_move_at', r.ai_next_move_at,
    'spores', r.spores,
    'last_tick', r.last_tick,
    'winner', r.winner,
    'scores', jsonb_build_object(
      '1', (select count(*) from jsonb_each_text(r.board) as cell(key, value) where value = '1'),
      '2', (select count(*) from jsonb_each_text(r.board) as cell(key, value) where value = '2')
    )
  ) from public.micelio_rooms r where r.code = upper(p_code)
$$;

-- Gana al infectar la base rival, o al controlar 18 casillas y al menos 7 de 17 nutrientes (40%).
create or replace function public.micelio_winner(p_board jsonb)
returns integer language sql immutable set search_path = public, pg_temp as $$
  select case
    when p_board ->> '1,4' = '2' then 2
    when p_board ->> '7,4' = '1' then 1
    when count(*) filter (where value = '1') >= 18
      and count(*) filter (where value = '1' and key = any(array['4,1','2,2','6,2','3,3','5,3','2,4','3,4','4,3','4,4','4,5','5,4','6,4','3,5','5,5','2,6','6,6','4,7'])) >= 7 then 1
    when count(*) filter (where value = '2') >= 18
      and count(*) filter (where value = '2' and key = any(array['4,1','2,2','6,2','3,3','5,3','2,4','3,4','4,3','4,4','4,5','5,4','6,4','3,5','5,5','2,6','6,6','4,7'])) >= 7 then 2
    else null
  end
  from jsonb_each_text(coalesce(p_board, '{}'::jsonb)) as cell(key, value)
$$;

create or replace function public.micelio_create_room(p_name text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_code text;
  v_key text := replace(gen_random_uuid()::text, '-', '');
  v_name text := left(trim(coalesce(p_name, '')), 18);
begin
  if v_name = '' then raise exception 'Escribe tu nombre para crear una sala.'; end if;
  loop
    v_code := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
    exit when not exists (select 1 from public.micelio_rooms where code = v_code);
  end loop;
  insert into public.micelio_rooms (code, players, board)
  values (v_code, jsonb_build_object('1', jsonb_build_object('name', v_name)), '{"1,4":1}'::jsonb);
  insert into public.micelio_secrets (code, key_one) values (v_code, v_key);
  return jsonb_build_object('code', v_code, 'player_key', v_key, 'seat', 1, 'state', public.micelio_public_state(v_code));
end
$$;

create or replace function public.micelio_create_ai_room(p_name text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_code text;
  v_key text := replace(gen_random_uuid()::text, '-', '');
  v_name text := left(trim(coalesce(p_name, '')), 18);
begin
  if v_name = '' then raise exception 'Escribe tu nombre para empezar una partida.'; end if;
  loop
    v_code := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
    exit when not exists (select 1 from public.micelio_rooms where code = v_code);
  end loop;
  insert into public.micelio_rooms (code, status, mode, players, board, ai_next_move_at)
  values (
    v_code,
    'playing',
    'ai',
    jsonb_build_object('1', jsonb_build_object('name', v_name), '2', jsonb_build_object('name', 'Espora IA')),
    '{"1,4":1,"7,4":2}'::jsonb,
    now() + interval '2 seconds' + random() * interval '1 second'
  );
  insert into public.micelio_secrets (code, key_one) values (v_code, v_key);
  return jsonb_build_object('code', v_code, 'player_key', v_key, 'seat', 1, 'state', public.micelio_public_state(v_code));
end
$$;

create or replace function public.micelio_join_room(p_code text, p_name text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_room public.micelio_rooms%rowtype;
  v_key text := replace(gen_random_uuid()::text, '-', '');
  v_name text := left(trim(coalesce(p_name, '')), 18);
begin
  if v_name = '' then raise exception 'Escribe tu nombre antes de unirte.'; end if;
  select * into v_room from public.micelio_rooms where code = upper(trim(p_code)) for update;
  if not found then raise exception 'No existe una sala con ese código.'; end if;
  if v_room.status <> 'waiting' then raise exception 'Esta sala ya está completa o la partida ha terminado.'; end if;
  update public.micelio_rooms
    set status = 'playing',
        players = players || jsonb_build_object('2', jsonb_build_object('name', v_name)),
        board = board || '{"7,4":2}'::jsonb,
        last_tick = now()
    where code = v_room.code;
  update public.micelio_secrets set key_two = v_key where code = v_room.code;
  return jsonb_build_object('code', v_room.code, 'player_key', v_key, 'seat', 2, 'state', public.micelio_public_state(v_room.code));
end
$$;

create or replace function public.micelio_get_game(p_code text)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_state jsonb;
begin
  v_state := public.micelio_public_state(upper(trim(p_code)));
  if v_state is null then raise exception 'No existe una partida con ese código.'; end if;
  return v_state;
end
$$;

create or replace function public.micelio_claim_cell(p_code text, p_key text, p_x integer, p_y integer)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_room public.micelio_rooms%rowtype;
  v_secrets public.micelio_secrets%rowtype;
  v_nutrients text[] := array['4,1','2,2','6,2','3,3','5,3','2,4','3,4','4,3','4,4','4,5','5,4','6,4','3,5','5,5','2,6','6,6','4,7'];
  v_invasions jsonb;
  v_expiry record;
  v_seat integer;
  v_spores integer[];
  v_ticks integer;
  v_income_one integer;
  v_income_two integer;
  v_cell text;
  v_board jsonb;
  v_adjacent boolean;
  v_winner integer;
  v_nutrient boolean;
  v_attack boolean;
  v_defend boolean;
  v_cost integer;
  v_owner integer;
begin
  if p_x not between 0 and 8 or p_y not between 0 and 8 then raise exception 'Casilla fuera del tablero.'; end if;
  select * into v_room from public.micelio_rooms where code = upper(trim(p_code)) for update;
  if not found then raise exception 'No existe esa partida.'; end if;
  select * into v_secrets from public.micelio_secrets where code = v_room.code;
  if p_key = v_secrets.key_one then v_seat := 1;
  elsif p_key = v_secrets.key_two and v_secrets.key_two is not null then v_seat := 2;
  else raise exception 'No tienes permiso para jugar en esta sala.'; end if;
  if v_room.status <> 'playing' then raise exception 'La partida no está activa.'; end if;
  v_board := v_room.board;
  v_invasions := coalesce(v_room.invasions, '{}'::jsonb);
  for v_expiry in select key, value from jsonb_each(v_invasions)
  loop
    if (v_expiry.value ->> 'expires_at')::timestamptz <= now() then
      v_board := v_board || jsonb_build_object(v_expiry.key, (v_expiry.value ->> 'attacker')::integer);
      v_invasions := v_invasions - v_expiry.key;
    end if;
  end loop;

  v_winner := public.micelio_winner(v_board);
  if v_winner is not null then
    update public.micelio_rooms set board = v_board, invasions = v_invasions, winner = v_winner, status = 'finished'
    where code = v_room.code;
    return public.micelio_public_state(v_room.code);
  end if;

  v_cell := p_x::text || ',' || p_y::text;
  v_nutrient := v_cell = any(v_nutrients);
  v_owner := nullif(v_board ->> v_cell, '')::integer;
  v_defend := coalesce(v_owner = v_seat and (v_invasions -> v_cell ->> 'attacker')::integer = 3 - v_seat, false);
  v_attack := coalesce(v_owner = 3 - v_seat and not (v_invasions ? v_cell), false);
  if v_owner is not null and not v_defend and not v_attack then raise exception 'Esa casilla no se puede atacar ahora.'; end if;
  v_adjacent := coalesce(
    v_board -> ((p_x - 1)::text || ',' || p_y::text) = to_jsonb(v_seat) or
    v_board -> ((p_x + 1)::text || ',' || p_y::text) = to_jsonb(v_seat) or
    v_board -> (p_x::text || ',' || (p_y - 1)::text) = to_jsonb(v_seat) or
    v_board -> (p_x::text || ',' || (p_y + 1)::text) = to_jsonb(v_seat),
    false
  );
  if not v_defend and not v_adjacent then raise exception 'Expándete junto a tu red o defiende una casilla invadida.'; end if;
  v_ticks := greatest(0, floor(extract(epoch from (now() - v_room.last_tick)) / 5)::integer);
  select 1 + count(*) filter (where value = '1' and key = any(v_nutrients)),
         1 + count(*) filter (where value = '2' and key = any(v_nutrients))
    into v_income_one, v_income_two
    from jsonb_each_text(v_board) as owned(key, value);
  v_spores := array[
    least(10, (v_room.spores ->> '1')::integer + v_ticks * v_income_one),
    least(10, (v_room.spores ->> '2')::integer + v_ticks * v_income_two)
  ];
  v_cost := case when v_attack then 3 when v_defend then 2 else 1 end;
  if v_spores[v_seat] < v_cost then
    if v_attack then raise exception 'Lanzar una invasión cuesta 3 esporas.'; end if;
    if v_defend then raise exception 'Defender el micelio cuesta 2 esporas.'; end if;
    raise exception 'Necesitas una espora para expandirte.';
  end if;
  v_spores[v_seat] := v_spores[v_seat] - v_cost;
  if v_defend then
    v_invasions := v_invasions - v_cell;
  elsif v_attack then
    v_invasions := v_invasions || jsonb_build_object(v_cell, jsonb_build_object(
      'attacker', v_seat,
      'expires_at', (now() + interval '8 seconds')
    ));
  else
    if v_nutrient then v_spores[v_seat] := least(10, v_spores[v_seat] + 2); end if;
    v_board := v_board || jsonb_build_object(v_cell, v_seat);
  end if;
  v_winner := public.micelio_winner(v_board);

  update public.micelio_rooms set
    board = v_board,
    invasions = v_invasions,
    spores = jsonb_build_object('1', v_spores[1], '2', v_spores[2]),
    last_tick = v_room.last_tick + make_interval(secs => v_ticks * 5),
    status = case when v_winner is not null then 'finished' else status end,
    winner = v_winner
  where code = v_room.code;
  return public.micelio_public_state(v_room.code);
end
$$;

-- La IA avanza con su propio reloj, no como respuesta al clic del jugador.
create or replace function public.micelio_tick_ai(p_code text, p_key text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_room public.micelio_rooms%rowtype;
  v_secrets public.micelio_secrets%rowtype;
  v_nutrients text[] := array['4,1','2,2','6,2','3,3','5,3','2,4','3,4','4,3','4,4','4,5','5,4','6,4','3,5','5,5','2,6','6,6','4,7'];
  v_board jsonb;
  v_invasions jsonb;
  v_spores integer[];
  v_ticks integer;
  v_income_one integer;
  v_income_two integer;
  v_x integer;
  v_y integer;
  v_cell text;
  v_capture boolean;
  v_nutrient boolean;
  v_winner integer;
begin
  select * into v_room from public.micelio_rooms where code = upper(trim(p_code)) for update;
  if not found then raise exception 'No existe una partida.'; end if;
  select * into v_secrets from public.micelio_secrets where code = v_room.code;
  if p_key is distinct from v_secrets.key_one then raise exception 'No tienes permiso para avanzar esta partida.'; end if;
  if v_room.mode <> 'ai' or v_room.status <> 'playing' or v_room.ai_next_move_at > now() then
    return public.micelio_public_state(v_room.code);
  end if;

  v_board := v_room.board;
  v_invasions := coalesce(v_room.invasions, '{}'::jsonb);
  -- Resolver invasiones vencidas antes de que la IA elija su siguiente movimiento.
  for v_cell in select key from jsonb_each(v_invasions)
    where (value ->> 'expires_at')::timestamptz <= now()
  loop
    v_board := v_board || jsonb_build_object(v_cell, (v_invasions -> v_cell ->> 'attacker')::integer);
    v_invasions := v_invasions - v_cell;
  end loop;

  v_ticks := greatest(0, floor(extract(epoch from (now() - v_room.last_tick)) / 5)::integer);
  select 1 + count(*) filter (where value = '1' and key = any(v_nutrients)),
         1 + count(*) filter (where value = '2' and key = any(v_nutrients))
    into v_income_one, v_income_two
    from jsonb_each_text(v_board) as owned(key, value);
  v_spores := array[
    least(10, (v_room.spores ->> '1')::integer + v_ticks * v_income_one),
    least(10, (v_room.spores ->> '2')::integer + v_ticks * v_income_two)
  ];

  -- Si la IA está siendo invadida, decide defender en su propio turno.
  select key into v_cell from jsonb_each(v_invasions)
    where (value ->> 'attacker')::integer = 1
      and v_board ->> key = '2'
    order by (value ->> 'expires_at')::timestamptz
    limit 1;
  if v_cell is not null and v_spores[2] >= 2 then
    v_spores[2] := v_spores[2] - 2;
    v_invasions := v_invasions - v_cell;
  else
    select candidate.x, candidate.y into v_x, v_y
    from (
      select x, y,
        (case
          when (x::text || ',' || y::text) = '1,4' then 220
          when v_board ->> (x::text || ',' || y::text) = '1'
            and (x::text || ',' || y::text) = any(v_nutrients) then 150
          when v_board ->> (x::text || ',' || y::text) = '1' then 50
          when (x::text || ',' || y::text) = any(v_nutrients) then 100
          else 0
        end) - (abs(x - 4) + abs(y - 4)) * 2 + random() as priority
      from generate_series(0, 8) as xs(x)
      cross join generate_series(0, 8) as ys(y)
      where (
          not (v_board ? (x::text || ',' || y::text))
          or (v_spores[2] >= 3
            and v_board ->> (x::text || ',' || y::text) = '1'
            and not (v_invasions ? (x::text || ',' || y::text)))
        )
        and (
          v_board -> ((x - 1)::text || ',' || y::text) = '2'::jsonb or
          v_board -> ((x + 1)::text || ',' || y::text) = '2'::jsonb or
          v_board -> (x::text || ',' || (y - 1)::text) = '2'::jsonb or
          v_board -> (x::text || ',' || (y + 1)::text) = '2'::jsonb
        )
    ) as candidate
    order by candidate.priority desc
    limit 1;

    if v_x is not null then
      v_cell := v_x::text || ',' || v_y::text;
      v_capture := v_board ->> v_cell = '1';
      v_nutrient := v_cell = any(v_nutrients);
      if v_capture then
        v_spores[2] := v_spores[2] - 3;
        v_invasions := v_invasions || jsonb_build_object(v_cell, jsonb_build_object(
          'attacker', 2, 'expires_at', now() + interval '8 seconds'
        ));
      else
        v_spores[2] := v_spores[2] - 1;
        if v_nutrient then v_spores[2] := least(10, v_spores[2] + 2); end if;
        v_board := v_board || jsonb_build_object(v_cell, 2);
      end if;
    end if;
  end if;

  v_winner := public.micelio_winner(v_board);
  update public.micelio_rooms set
    board = v_board,
    invasions = v_invasions,
    spores = jsonb_build_object('1', v_spores[1], '2', v_spores[2]),
    last_tick = v_room.last_tick + make_interval(secs => v_ticks * 5),
    ai_next_move_at = now() + interval '4 seconds' + random() * interval '3 seconds',
    winner = v_winner,
    status = case when v_winner is not null then 'finished' else status end
  where code = v_room.code;
  return public.micelio_public_state(v_room.code);
end
$$;

create or replace function public.micelio_resolve_invasions(p_code text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_room public.micelio_rooms%rowtype;
  v_board jsonb;
  v_invasions jsonb;
  v_expiry record;
  v_winner integer;
  v_changed boolean := false;
begin
  select * into v_room from public.micelio_rooms where code = upper(trim(p_code)) for update;
  if not found then raise exception 'No existe una partida con ese código.'; end if;
  if v_room.status <> 'playing' then return public.micelio_public_state(v_room.code); end if;
  v_board := v_room.board;
  v_invasions := coalesce(v_room.invasions, '{}'::jsonb);
  for v_expiry in select key, value from jsonb_each(v_invasions)
  loop
    if (v_expiry.value ->> 'expires_at')::timestamptz <= now() then
      v_board := v_board || jsonb_build_object(v_expiry.key, (v_expiry.value ->> 'attacker')::integer);
      v_invasions := v_invasions - v_expiry.key;
      v_changed := true;
    end if;
  end loop;
  if not v_changed then return public.micelio_public_state(v_room.code); end if;
  v_winner := public.micelio_winner(v_board);
  update public.micelio_rooms set
    board = v_board,
    invasions = v_invasions,
    winner = v_winner,
    status = case when v_winner is not null then 'finished' else status end
  where code = v_room.code;
  return public.micelio_public_state(v_room.code);
end
$$;

revoke all on function public.micelio_public_state(text) from public, anon, authenticated;
revoke all on function public.micelio_winner(jsonb) from public, anon, authenticated;
revoke all on function public.micelio_create_room(text) from public;
revoke all on function public.micelio_create_ai_room(text) from public;
revoke all on function public.micelio_join_room(text, text) from public;
revoke all on function public.micelio_get_game(text) from public;
revoke all on function public.micelio_claim_cell(text, text, integer, integer) from public;
revoke all on function public.micelio_tick_ai(text, text) from public;
revoke all on function public.micelio_resolve_invasions(text) from public;
grant execute on function public.micelio_create_room(text) to anon, authenticated;
grant execute on function public.micelio_create_ai_room(text) to anon, authenticated;
grant execute on function public.micelio_join_room(text, text) to anon, authenticated;
grant execute on function public.micelio_get_game(text) to anon, authenticated;
grant execute on function public.micelio_claim_cell(text, text, integer, integer) to anon, authenticated;
grant execute on function public.micelio_tick_ai(text, text) to anon, authenticated;
grant execute on function public.micelio_resolve_invasions(text) to anon, authenticated;

-- Recarga el catálogo RPC de PostgREST después de instalar las funciones.
notify pgrst, 'reload schema';
