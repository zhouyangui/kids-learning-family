// 与 Worker 通信 + 本地持久化（localStorage）
const API = {
  get server(){ return localStorage.getItem('cv.server') || '' },
  set server(v){ localStorage.setItem('cv.server', v) },
  get token(){ return localStorage.getItem('cv.token') || '' },
  set token(v){ v ? localStorage.setItem('cv.token', v) : localStorage.removeItem('cv.token') },
  get deviceId(){ return localStorage.getItem('cv.deviceId') || '' },
  set deviceId(v){ v ? localStorage.setItem('cv.deviceId', v) : localStorage.removeItem('cv.deviceId') },
  get childName(){ return localStorage.getItem('cv.childName') || '小朋友' },

  // 媒体/封面：HTML <video>/<img> 不能设请求头，用 ?t= query 令牌
  mediaUrl(rel){ return `${this.server}${rel}?t=${encodeURIComponent(this.token)}` },

  authHeaders(){ return this.token ? { 'Authorization': `Bearer ${this.token}` } : {} },

  async activate(server, pin, name){
    const r = await fetch(`${server}/api/activate`, {
      method:'POST', headers:{'content-type':'application/json'},
      body: JSON.stringify({ pin, name })
    });
    if(r.status === 403) throw new Error('密码不正确');
    if(!r.ok) throw new Error('激活失败（'+r.status+'）');
    const j = await r.json();
    this.server = server; this.token = j.token; this.deviceId = j.deviceId || '';
    return j;
  },

  async library(){
    const r = await fetch(`${this.server}/api/library`, { headers: this.authHeaders() });
    if(r.status === 401){ this.token=''; throw new Error('unauthorized'); }
    if(!r.ok) throw new Error('网络错误');
    return r.json();
  },

  todayKey(){ const d=new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}` },
  minuteOfDay(){ const d=new Date(); return d.getHours()*60+d.getMinutes() },

  async progress(){
    const r = await fetch(`${this.server}/api/progress?day=${this.todayKey()}`, { headers: this.authHeaders() });
    if(r.status === 401){ this.token=''; throw new Error('unauthorized'); }
    if(!r.ok) throw new Error('网络错误');
    const j = await r.json();
    if(j.deviceId) this.deviceId = j.deviceId;
    return j;
  },

  async postProgress(videoId, positionSec, deltaSec){
    try{
      const r = await fetch(`${this.server}/api/progress`, {
        method:'POST', headers:{'content-type':'application/json', ...this.authHeaders()},
        body: JSON.stringify({ videoId, positionSec, day:this.todayKey(), deltaSec:Math.max(0,deltaSec), minuteOfDay:this.minuteOfDay() })
      });
      return r.ok ? r.json() : {};
    }catch(e){ return {}; }
  },

  async saveRules(pin, dailyLimitMin, allowedStart, allowedEnd){
    const r = await fetch(`${this.server}/api/rules`, {
      method:'POST', headers:{'content-type':'application/json', ...this.authHeaders()},
      body: JSON.stringify({ pin, dailyLimitMin, allowedStart, allowedEnd })
    });
    if(r.status === 403) throw new Error('密码不正确');
    if(!r.ok) throw new Error('保存失败');
  },

  // ===== 方案 A：多孩子 / B站导入 / 统计 =====
  async adminPost(path, payload){
    const r = await fetch(`${this.server}${path}`, {
      method:'POST', headers:{'content-type':'application/json', ...this.authHeaders()},
      body: JSON.stringify(payload)
    });
    const j = await r.json().catch(()=>({}));
    if(r.status === 403) throw new Error('家长密码不正确');
    if(!r.ok) throw new Error(j.error || `请求失败（${r.status}）`);
    return j;
  },

  switchProfile(profileId){
    return this.adminPost('/api/profile/switch', {profileId});
  },

  adminLibrary(pin){
    return this.adminPost('/api/admin/library', {pin});
  },

  adminProfiles(pin, action='list', payload={}){
    return this.adminPost('/api/admin/profiles', {pin, action, ...payload});
  },

  adminAssign(pin, profileId, videoIds, assign=true){
    return this.adminPost('/api/admin/assign', {pin, profileId, videoIds, assign});
  },

  adminAssignments(pin){
    return this.adminPost('/api/admin/assignments', {pin});
  },

  adminBiliIngest(pin, source, items){
    return this.adminPost('/api/admin/bili/ingest', {pin, source, items});
  },

  adminBiliList(pin, sourceId){
    return this.adminPost('/api/admin/bili/list', {pin, sourceId:sourceId||null});
  },

  adminBiliApprove(pin, keys, assignTo=[], category='B站'){
    return this.adminPost('/api/admin/bili/approve', {pin, keys, assignTo, category});
  },

  adminBiliRefresh(pin, sourceId){
    return this.adminPost('/api/admin/bili/refresh', {pin, sourceId:sourceId||null});
  },

  adminStats(pin, from, to, profileId){
    return this.adminPost('/api/admin/stats', {pin, from:from||null, to:to||null, profileId:profileId||null});
  },

  logout(){ this.token=''; this.deviceId=''; }
};
