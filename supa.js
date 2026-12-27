// Remplace le WebSocket de l'ancien serveur par Supabase, avec les mêmes messages.
const sb = supabase.createClient('https://kvavigqpudcfaynoxeip.supabase.co',
  'sb_publishable_M5kZiZKOhK4TqJulWKX_Lw_yKxsjwOW');
const GROUP = 'group';

class SupaSocket {
  constructor() {
    this.readyState = 0;
    this.uid = null;
    this.open = null;       // conversation affichée
    this.inRoom = false;
    this.queue = Promise.resolve();
    setTimeout(() => this.start().catch((e) => this.fail(e)), 0);
  }

  emit(msg) { this.onmessage?.({ data: JSON.stringify(msg) }); }

  fail(e, code = 1006) {
    console.error(e);
    if (this.readyState === 3) return;
    this.readyState = 3;
    sb.removeAllChannels();
    this.onclose?.({ code });
  }

  async start() {
    this.readyState = 1;
    this.onopen?.();
  }

  send(json) {
    const msg = JSON.parse(json);
    this.queue = this.queue.then(() => this.handle(msg)).catch((e) => {
      console.error(e);
      this.emit({ type: 'error', text: e.message || 'Erreur réseau' });
    });
  }

  check({ data, error }) { if (error) throw error; return data; }

  async handle(msg) {
    if (msg.type === 'register') return this.register(msg.name);
    if (msg.type === 'hello') {
      const { data } = await sb.auth.getSession();
      if (!data.session) return this.fail('session absente', 4001);
      return this.login(data.session.user.id);
    }
    if (!this.uid) return;
    const other = msg.with ?? msg.to;
    const to = other === GROUP ? null : other;

    if (msg.type === 'open') { this.open = other; return this.history(other); }
    if (msg.type === 'voice') {
      const blob = await (await fetch(msg.data)).blob();
      const type = blob.type.split(';')[0];
      const path = `${this.uid}/${crypto.randomUUID()}`;
      this.check(await sb.storage.from('voices').upload(path, blob, { contentType: type }));
      this.check(await sb.from('voices').insert({ from_id: this.uid, to_id: to, path }));
      sb.functions.invoke('push', { body: { to: other, kind: 'voice' } });
      return;
    }
    if (msg.type === 'delete') {
      const rows = this.check(await sb.from('voices').delete().eq('id', msg.id).select('path'));
      if (rows.length) await sb.storage.from('voices').remove(rows.map((r) => r.path));
      return;
    }
    if (msg.type === 'signal') {
      this.check(await sb.from('signals').insert({ from_id: this.uid, to_id: msg.to, data: msg.data }));
      const kind = msg.data?.sdp?.type === 'offer' ? 'call' : msg.data?.bye ? 'cancel' : null;
      if (kind) sb.functions.invoke('push', { body: { to: msg.to, kind } });
      return;
    }
    if (msg.type === 'room') {
      this.inRoom = msg.action === 'join';
      return this.presence?.track({ room: this.inRoom });
    }
    if (msg.type === 'fcm') {
      this.check(await sb.from('devices').upsert({ user_id: this.uid, fcm_token: msg.token }));
      return;
    }
    if (msg.type === 'deleteUser') {
      this.check(await sb.from('profiles').delete().eq('id', msg.id));
      return this.users();
    }
  }

  async register(name) {
    let { data } = await sb.auth.getSession();
    if (!data.session) data = this.check(await sb.auth.signInAnonymously());
    const id = data.session.user.id;
    const { error } = await sb.from('profiles').insert({ id, name: name.trim() });
    if (error && !(error.code === '23505' && error.message.includes('pkey'))) {
      return this.emit({ type: 'error', text: error.code === '23505' ? 'Ce nom est déjà pris' : 'Nom invalide' });
    }
    this.emit({ type: 'registered', id, token: id });
    await this.login(id);
  }

  async login(id) {
    const me = this.check(await sb.from('profiles').select().eq('id', id).maybeSingle());
    if (!me) { await sb.auth.signOut(); return this.fail('profil supprimé', 4001); }
    this.uid = id;
    this.presence = sb.channel('presence', { config: { private: true, presence: { key: id } } })
      .on('presence', { event: 'sync' }, () => { this.users(); this.room(); })
      .subscribe((s) => {
        if (s === 'SUBSCRIBED') this.presence.track({ room: this.inRoom });
        if (s === 'CHANNEL_ERROR') this.fail('canal de présence refusé');
      });
    sb.channel('db')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'profiles' }, (c) => {
        if (c.eventType === 'DELETE' && c.old.id === this.uid) return this.fail('compte supprimé', 4001);
        this.users();
      })
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'voices' }, (c) => this.incoming(c.new))
      .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'voices' }, (c) => {
        this.emit({ type: 'deleted', with: this.open, id: c.old.id });
        this.users();
      })
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'signals', filter: `to_id=eq.${id}` },
        (c) => this.signal(c.new))
      .subscribe(async (s) => {
        if (s !== 'SUBSCRIBED') return;
        // appel arrivé pendant que l'application était fermée
        const since = new Date(Date.now() - 45000).toISOString();
        const { data } = await sb.from('signals').select().eq('to_id', id).gt('created_at', since).order('id');
        data?.forEach((row) => this.signal(row));
      });
    this.emit({ type: 'welcome' });
    await this.users();
  }

  async signal(row) {
    if (row.id <= (this.lastSignal || 0)) return;
    this.lastSignal = row.id;
    this.emit({ type: 'signal', from: row.from_id, data: row.data });
    await sb.from('signals').delete().eq('id', row.id);
  }

  members() { return Object.entries(this.presence?.presenceState() || {}).filter(([, v]) => v.some((p) => p.room)).map(([k]) => k); }
  room() { this.emit({ type: 'room', members: this.members() }); }

  async users() {
    if (!this.uid) return;
    const [{ data: people }, { data: voices }] = await Promise.all([
      sb.from('profiles').select(),
      sb.from('voices').select('from_id,to_id,created_at').order('created_at', { ascending: false }).limit(500),
    ]);
    if (!people || !voices) return;
    const online = this.presence?.presenceState() || {};
    const last = (f) => { const v = voices.find(f); return v ? Date.parse(v.created_at) : 0; };
    this.emit({
      type: 'users',
      admin: people.some((p) => p.id === this.uid && p.role === 'admin'),
      users: people.filter((p) => p.id !== this.uid).map((p) => ({
        id: p.id, name: p.name, role: p.role, online: p.id in online,
        last: last((v) => v.to_id && [v.from_id, v.to_id].includes(p.id) && [v.from_id, v.to_id].includes(this.uid)),
      })),
      group: { last: last((v) => !v.to_id), members: this.members() },
    });
  }

  async view(row) {
    const blob = this.check(await sb.storage.from('voices').download(row.path));
    const data = await new Promise((ok, ko) => {
      const r = new FileReader();
      r.onload = () => ok(r.result); r.onerror = ko;
      r.readAsDataURL(blob);
    });
    return { id: row.id, mine: row.from_id === this.uid, data, time: Date.parse(row.created_at) };
  }

  async history(other) {
    let q = sb.from('voices').select().order('created_at', { ascending: false }).limit(30);
    q = other === GROUP ? q.is('to_id', null)
      : q.or(`and(from_id.eq.${this.uid},to_id.eq.${other}),and(from_id.eq.${other},to_id.eq.${this.uid})`);
    const rows = this.check(await q).reverse();
    this.emit({ type: 'history', with: other, voices: await Promise.all(rows.map((r) => this.view(r))) });
  }

  async incoming(row) {
    const other = !row.to_id ? GROUP : row.from_id === this.uid ? row.to_id : row.from_id;
    if (other === this.open) this.emit({ type: 'voice', with: other, voice: await this.view(row) });
    await this.users();
  }
}
