-- Support-ops schema on hosted Forkbase (applied with POST /platform/v1/migrations).
-- Every table a customer owns carries customer_id: agent runs are started with
-- tenant = {column: "customer_id", value: <the customer>}, so a run's world only holds that customer's rows.

create table if not exists customers (
  customer_id text primary key,
  name        text not null,
  email       text not null,
  phone       text,
  tier        text not null default 'standard',
  created_at  timestamptz not null default now()
);

create table if not exists products (
  sku          text primary key,
  name         text not null,
  price_cents  integer not null check (price_cents >= 0),
  fragile      boolean not null default false
);

create table if not exists orders (
  order_id     text primary key,
  customer_id  text not null references customers(customer_id),
  status       text not null,              -- placed | shipped | in_transit | delivered | cancelled
  placed_at    timestamptz not null,
  delivered_at timestamptz,
  total_cents  integer not null check (total_cents >= 0),
  currency     text not null default 'usd',
  payment_id   text not null,              -- id in the payments sandbox
  shipment_id  text not null               -- id in the logistics sandbox
);

create table if not exists order_items (
  item_id          text primary key,
  order_id         text not null references orders(order_id),
  customer_id      text not null references customers(customer_id),
  sku              text not null references products(sku),
  qty              integer not null check (qty > 0),
  unit_price_cents integer not null check (unit_price_cents >= 0)
);

create table if not exists support_tickets (
  ticket_id   text primary key,
  customer_id text not null references customers(customer_id),
  order_id    text references orders(order_id),
  category    text not null,               -- damaged | missing | late | other
  status      text not null default 'open',-- open | resolved | escalated | denied
  summary     text not null,
  resolution  text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- Refunds the agent may settle on its own (at most refund_policy.auto_refund_limit_cents each).
create table if not exists refunds (
  refund_id    text primary key,
  customer_id  text not null references customers(customer_id),
  order_id     text not null references orders(order_id),
  ticket_id    text references support_tickets(ticket_id),
  amount_cents integer not null check (amount_cents > 0),
  currency     text not null default 'usd',
  reason       text not null,
  created_at   timestamptz not null default now()
);

-- Refunds above the auto limit. Any write here is held for a person by the merge policy (review_tables).
create table if not exists refund_escalations (
  escalation_id text primary key,
  customer_id   text not null references customers(customer_id),
  order_id      text not null references orders(order_id),
  ticket_id     text references support_tickets(ticket_id),
  amount_cents  integer not null check (amount_cents > 0),
  currency      text not null default 'usd',
  reason        text not null,
  created_at    timestamptz not null default now()
);

-- The business's refund rules, as data. No customer_id column: every run reads it whole.
-- The merge policy's `tables` list leaves it out, so an agent can never change it.
create table if not exists refund_policy (
  key       text primary key,
  value_int integer,
  note      text not null
);
