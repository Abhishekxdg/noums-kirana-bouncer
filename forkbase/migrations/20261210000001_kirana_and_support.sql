-- Incremental migration adding Kirana Store tables alongside existing support_ops tables.

create table if not exists kirana_bills (
  bill_id      text primary key,
  customer_id  text not null references customers(customer_id),
  items_json   text not null,
  total_inr    integer not null check (total_inr >= 0),
  status       text not null default 'confirmed',
  notes        text,
  created_at   timestamptz not null default now()
);

create table if not exists kirana_reorders (
  reorder_id   text primary key,
  customer_id  text not null references customers(customer_id),
  sku          text not null,
  qty          integer not null check (qty > 0),
  supplier     text not null,
  message      text not null,
  created_at   timestamptz not null default now()
);
