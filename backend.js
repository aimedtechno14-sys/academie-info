/* يربط الواجهة بـ Supabase: الحسابات والتقدم والدفع والشهادات والتحقق.
   يُحمَّل بعد السكربت الرئيسي، ويستبدل دوال الوضع التجريبي. */
(function () {
  const C = window.ITQAN_CONFIG || {};
  if (!C.SUPABASE_URL || C.SUPABASE_URL.includes('YOUR-PROJECT') || !window.supabase) return; // يبقى الوضع التجريبي

  const sb = window.supabase.createClient(C.SUPABASE_URL, C.SUPABASE_ANON_KEY);
  window.SB_LIVE = true;
  let user = null;

  /* ---------- الحساب: الواجهة في app.js، وهنا الربط بـ Supabase Auth ---------- */
  // الدخول برقم الهاتف دون رسائل SMS (مكلفة): يُنشأ الحساب ببريد داخلي مشتق من الرقم عبر الدالة signup-phone،
  // ثم يدخل الطالب بالرقم وكلمة المرور. الرقم يُحفظ في user_metadata.phone.
  const PHONE_DOMAIN = C.PHONE_EMAIL_DOMAIN || 'phone.itqan.app';
  const loginEmail = (id) => (id.kind === 'phone' ? 'p' + id.key.replace(/\D/g, '') + '@' + PHONE_DOMAIN : id.key);
  const meOf = (u) => {
    const m = u.user_metadata || {};
    return { name: m.full_name || (u.email || '').split('@')[0], kind: m.phone ? 'phone' : 'email', show: m.phone ? '0' + m.phone.slice(4) : u.email };
  };
  const authErr = (e) => {
    const s = (e && e.message) || '';
    if (/invalid login/i.test(s)) return t('البريد أو الرقم أو كلمة المرور غير صحيحة.');
    if (/already|registered|exists/i.test(s)) return t('هذا الحساب مسجل من قبل. سجّل الدخول.');
    if (/not confirmed/i.test(s)) return t('أكّد بريدك الإلكتروني أولاً من الرسالة التي وصلتك.');
    return s || t('تعذر الاتصال. تحقق من الإنترنت وحاول مجدداً.');
  };
  authSignIn = async function (id, pw) {
    const r = await sb.auth.signInWithPassword({ email: loginEmail(id), password: pw });
    if (r.error) return { error: authErr(r.error) };
    user = r.data.user; await hydrate();
    return { user: meOf(user) };
  };
  authSignUp = async function (name, id, pw) {
    if (id.kind === 'phone') {
      const f = await sb.functions.invoke('signup-phone', { body: { phone: id.key, password: pw, name } });
      if (f.error) {
        let code = ''; try { code = (await f.error.context.json()).error; } catch (e) {}
        return { error: code === 'exists' ? t('هذا الحساب مسجل من قبل. سجّل الدخول.') : t('تعذر إنشاء الحساب. حاول مجدداً.') };
      }
      return authSignIn(id, pw);
    }
    const r = await sb.auth.signUp({ email: id.key, password: pw, options: { data: { full_name: name }, emailRedirectTo: location.origin + location.pathname } });
    if (r.error) return { error: authErr(r.error) };
    // عند تفعيل تأكيد البريد، يعيد Supabase حساباً بلا هويات إن كان البريد مسجلاً من قبل
    if (r.data.user && Array.isArray(r.data.user.identities) && r.data.user.identities.length === 0) return { error: t('هذا الحساب مسجل من قبل. سجّل الدخول.') };
    if (!r.data.session) return { info: t('تم إنشاء الحساب. افتح رسالة التأكيد في بريدك ثم سجّل الدخول.') };
    user = r.data.user; await hydrate();
    return { user: meOf(user) };
  };
  authSignOut = async function () {
    await sb.auth.signOut(); user = null;
    S.unlocked = []; S.done = {}; S.certs = []; S.exams = {}; S.payReq = [];
  };
  authReset = async function (email) {
    const r = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
    return r.error ? { error: authErr(r.error) } : { info: t('أرسلنا رابط الاسترجاع إلى بريدك. افتحه لتعيين كلمة مرور جديدة.') };
  };
  authSetPassword = async function (pw) {
    const r = await sb.auth.updateUser({ password: pw });
    if (r.error) return { error: authErr(r.error) };
    user = r.data.user; await hydrate();
    return { user: meOf(user) };
  };
  // رابط الاسترجاع يعيد الطالب إلى المنصة: نطلب منه كلمة المرور الجديدة
  sb.auth.onAuthStateChange((ev) => { if (ev === 'PASSWORD_RECOVERY') openAuth('newpw'); });

  async function requireAuth() {
    if (user) return true;
    const { data } = await sb.auth.getSession();
    if (data.session) { user = data.session.user; setMe(meOf(user)); await hydrate(); return true; }
    return needAuth();
  }

  /* ---------- مزامنة الحالة من قاعدة البيانات ---------- */
  // إجابات الزائر الصحيحة في الدروس المجانية: تُعاد على الخادم بعد الدخول فيُحفظ تقدّمه
  const guestAns = {};
  async function replayGuest() {
    for (const cid of Object.keys(guestAns)) for (const idx of Object.keys(guestAns[cid]))
      await sb.rpc('submit_answer', { p_course: cid, p_lesson: +idx, p_choice: guestAns[cid][idx] });
    Object.keys(guestAns).forEach((k) => delete guestAns[k]);
  }
  async function hydrate() {
    await replayGuest();
    const [en, pr, ce, ex, rq] = await Promise.all([
      sb.from('enrollments').select('course_id').eq('status', 'paid'),
      sb.from('progress').select('course_id,lesson_idx'),
      sb.from('certificates').select('serial,course_id,bundle_id,holder,issued_at'),
      sb.from('exam_passes').select('course_id,score'),
      sb.from('payment_requests').select('id,course_id,bundle_id,reference,status,amount_dzd,note').order('created_at')
    ]);
    S.exams = {};
    (ex.data || []).forEach((r) => { S.exams[r.course_id] = { passed: true, score: r.score }; });
    S.payReq = (rq.data || []).map((r) => ({ id: r.id, target: r.bundle_id || r.course_id, ref: r.reference, status: r.status, amount: r.amount_dzd, note: r.note }));
    S.unlocked = (en.data || []).map((r) => r.course_id).filter(Boolean);
    S.done = {};
    (pr.data || []).forEach((r) => { (S.done[r.course_id] = S.done[r.course_id] || []).push(r.lesson_idx); });
    // شهادة مسار (course_id) أو الشهادة الشاملة للباقة (bundle_id) التي تذكر كل تخصصاتها
    S.certs = (ce.data || []).map((r) => ({
      serial: r.serial, courseId: r.course_id || r.bundle_id,
      courseName: r.course_id ? (course(r.course_id) || { name: r.course_id }).name : (BUNDLES.find((b) => b.id === r.bundle_id) || { name: r.bundle_id }).name,
      holder: r.holder, date: new Date(r.issued_at).toLocaleDateString('fr-DZ')
    }));
    await fetchLessons();
    renderGrid(); renderCerts(); payNotices();
  }

  // يحدّث أسماء المسارات وأسعارها وقائمة الدروس من قاعدة البيانات
  async function syncOutline() {
    const r = await sb.rpc('course_outline');
    if (r.error || !r.data || !r.data.length) return;
    const byCourse = {};
    r.data.forEach((row) => { (byCourse[row.course_id] = byCourse[row.course_id] || { row, items: [] }).items.push(row); });
    Object.keys(byCourse).forEach((cid) => {
      const { row, items } = byCourse[cid];
      let c = course(cid);
      if (!c) { c = { id: cid, code: row.code, letter: row.code[0], name: row.name, price: row.price_dzd, lessons: [] }; COURSES.push(c); }
      c.name = row.name; c.price = row.price_dzd; c.guest = row.guest_lessons || 0;
      c.lessons = items.sort((a, b) => a.idx - b.idx).map((it) => {
        const old = c.lessons[it.idx];
        return old && old[0] === it.title ? old : [it.title, null, null, [], null];
      });
    });
    // الباقات: الاسم والسعر والمسارات من قاعدة البيانات
    const [bu, bc] = await Promise.all([sb.from('bundles').select('*'), sb.from('bundle_courses').select('*')]);
    if (!bu.error && !bc.error && bu.data.length) {
      BUNDLES.length = 0;
      bu.data.forEach((b) => BUNDLES.push({ id: b.id, name: b.name, price: b.price_dzd,
        courses: bc.data.filter((x) => x.bundle_id === b.id).map((x) => x.course_id) }));
    }
    renderGrid();
  }

  // يملأ نص الدروس وأسئلتها من قاعدة البيانات. تعيد RLS الدروس المسموح بها فقط.
  async function fetchLessons() {
    const r = await sb.from('lessons').select('course_id,idx,body,question,options,video_url');
    (r.data || []).forEach((row) => {
      const c = course(row.course_id), L = c && c.lessons[row.idx];
      if (L) { L[1] = row.body; L[2] = row.question; L[3] = row.options; L[4] = row.video_url; }
    });
  }
  window.loadLesson = async function (cid, idx) {
    await fetchLessons();
    const L = course(cid).lessons[idx];
    if (L[1] == null) { L[1] = t('تعذر تحميل هذا الدرس. تأكد من تسجيل الدخول ومن اشتراكك في المسار.'); L[2] = ''; L[3] = []; }
    if (cur && cur.id === cid && li === idx) renderPlayer();
  };

  /* ---------- استبدال دوال الوضع التجريبي ---------- */
  const _openCourse = openCourse;
  openCourse = async function (id) { if ((!user && guestMax(course(id))) || await requireAuth()) _openCourse(id); };

  // التصحيح على الخادم: الإجابات الصحيحة لا تصل إلى المتصفح أبداً
  answer = async function (i) {
    if (guestLocked(cur, li)) return;
    const btns = [...document.querySelectorAll('[data-o]')];
    btns.forEach((b) => b.classList.remove('right', 'wrong'));
    const fb = $('#fb');
    const lesson = li, cid = cur.id;
    const r = await sb.rpc('submit_answer', { p_course: cid, p_lesson: lesson, p_choice: i });
    if (r.error) { fb.innerHTML = '<span style="color:var(--bad)">' + t('تعذر التحقق من الإجابة. حاول مجدداً.') + '</span>'; return; }
    if (r.data === true) {
      if (btns[i]) btns[i].classList.add('right');
      fb.innerHTML = '<span style="color:var(--ok)">' + t('إجابة صحيحة ✓') + '</span>';
      const d = S.done[cid] = S.done[cid] || [];
      if (!user) (guestAns[cid] = guestAns[cid] || {})[lesson] = i;
      if (!d.includes(lesson)) { d.push(lesson); setTimeout(renderPlayer, 700); }
    } else {
      if (btns[i]) btns[i].classList.add('wrong');
      fb.innerHTML = '<span style="color:var(--bad)">' + t('ليست الإجابة الصحيحة. أعد قراءة الدرس وحاول مجدداً.') + '</span>';
    }
  };

  // الاشتراك بكود التفعيل: يُتحقق منه على الخادم (يُستعمل مرة واحدة ولحساب واحد)، ثم نعيد تحميل الاشتراكات
  redeemCode = async function (code) {
    if (!(await requireAuth())) return { error: 'login' };
    const r = await sb.rpc('redeem_code', { p_code: code });
    if (r.error) return { error: 'net' };
    if (r.data && r.data.ok) await hydrate();
    return r.data || { error: 'net' };
  };

  // الاختبار النهائي: الأسئلة تُصحَّح على الخادم
  gradeExam = async function (cid, ans, prac) {
    const r = await sb.rpc('submit_exam', { p_course: cid, p_answers: ans, p_practical: prac });
    if (r.error) throw r.error;
    const row = Array.isArray(r.data) ? r.data[0] : r.data;
    return { correct: row.correct, total: row.total, passed: row.passed };
  };

  generate = async function () {
    const name = $('#holder').value.trim();
    if (name.length < 3) { toast(t('اكتب اسمك الكامل أولاً')); return; }
    const r = await sb.rpc('issue_certificate', { p_course: cur.id, p_holder: name });
    if (r.error) { toast(t('تعذر إصدار الشهادة: ') + r.error.message); return; }
    const row = Array.isArray(r.data) ? r.data[0] : r.data;
    const ct = { serial: row.serial, courseId: cur.id, courseName: cur.name, holder: row.holder, date: new Date(row.issued_at).toLocaleDateString('fr-DZ') };
    if (row.holder !== name) toast(t('لديك شهادة لهذا المسار باسم {n}', { n: row.holder }));
    if (!S.certs.some((x) => x.serial === ct.serial)) S.certs.push(ct);
    renderCerts(); showCert(ct);
    checkBundleCerts().then((pc) => { if (pc) setTimeout(() => { toast(t('مبروك! حصلت على «{name}» التي تجمع كل تخصصاتك.', { name: t(pc.courseName) }), 6000); showCert(pc); }, 1200); });
  };

  // الشهادة الشاملة تُصدر من الخادم بعد التحقق من شهادات كل مسارات الباقة
  issueBundleCert = async function (b) {
    const r = await sb.rpc('issue_bundle_certificate', { p_bundle: b.id });
    if (r.error) return null;
    const row = Array.isArray(r.data) ? r.data[0] : r.data;
    const ct = { serial: row.serial, courseId: b.id, courseName: b.name, holder: row.holder, date: new Date(row.issued_at).toLocaleDateString('fr-DZ') };
    if (!S.certs.some((x) => x.serial === ct.serial)) S.certs.push(ct);
    return ct;
  };

  $('#verifyBtn').onclick = async () => {
    const v = $('#serialIn').value.trim().toUpperCase(), out = $('#verifyOut');
    if (!v) { out.innerHTML = '<span style="color:var(--bad)">' + t('أدخل الرقم التسلسلي.') + '</span>'; return; }
    const r = await sb.rpc('verify_certificate', { p_serial: v });
    const row = r.data && r.data[0];
    out.innerHTML = row
      ? `<span style="color:var(--ok)">${t('شهادة صحيحة ✓')}</span><br>${t('الحامل:')} ${esc(row.holder)}<br>${t('المسار:')} ${esc(t(row.course_name))}<br>${t('التاريخ:')} ${new Date(row.issued_at).toLocaleDateString(LOCALE[LANG])}`
      : '<span style="color:var(--bad)">' + t('رقم غير موجود في سجلات المنصة.') + '</span>';
  };

  // رابط التحقق من رمز QR:  /?verify=ITQ-...
  const q = new URLSearchParams(location.search);
  if (q.get('verify')) openVerify(q.get('verify'));

  // الحفظ المحلي لا يلزم في الوضع المربوط
  save = function () {};
  syncOutline();
  sb.auth.getSession().then(({ data }) => {
    if (data.session) { user = data.session.user; setMe(meOf(user)); hydrate(); }
    else { setMe(null); authAutoOpen(); }
  });
  if (q.get('paid')) toast(t('تم استلام الدفع. تُفتح المسارات خلال لحظات.'));
})();
