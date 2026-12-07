import type { Student } from '#shared/siga'
import { cleanMessage } from './siga'
import {
  openSchoolSession,
  schoolApiGet,
  schoolApiPost,
  schoolCall,
  schoolGetUserData,
  schoolOk,
  schoolOriginFromRedirect,
  serviceUrlForOrigin,
  SchoolResult,
  type SchoolEnvelope,
  type SchoolUserInfo
} from './school'
import { serverT } from './text'
import {
  asBookings,
  asHome,
  asList,
  asMenus,
  asProfile,
  asWallet,
  asWalletCreateDraft,
  asWalletEchelons,
  accountCollectionBlocked,
  extractPlatesFromUnknown,
  formatPortalDay,
  normalizeStudents,
  walletAllowsTopUp,
  type BookingPlate
} from './views'

interface PortalState {
  origin: string
  serviceUrl: string
  authToken: string
  user: SchoolUserInfo
  discovered: boolean
  inflight: Promise<void> | null
  ready: boolean
  message?: string
  /** Last successful AuthToken probe (ms). */
  checkedAt?: number
}

const PORTAL_FRESH_MS = 2 * 60 * 1000

interface ModuleResult {
  ok: boolean
  payload: unknown
  message?: string
  source: string | null
  canTopUp: boolean
  canSaveDays: boolean
  needRelogin?: boolean
}

const store = ((globalThis as { __sigaPortals?: Map<string, PortalState> }).__sigaPortals ??= new Map<string, PortalState>())
const bindInflight = ((globalThis as { __sigaBindInflight?: Map<string, Promise<PortalState>> }).__sigaBindInflight ??= new Map<string, Promise<PortalState>>())

export function dropPortal(sessionId: string) {
  store.delete(sessionId)
  bindInflight.delete(sessionId)
}

export async function bindSchool(
  sessionId: string,
  input: { redirect: string, username?: string, password?: string, authToken?: string | null, user?: SchoolUserInfo | null }
) {
  const existing = store.get(sessionId)
  if (existing?.ready && existing.authToken && !input.username && !input.password) return existing

  const pending = bindInflight.get(sessionId)
  if (pending) return pending

  const work = (async () => {
    if (input.authToken && input.user) {
      const origin = schoolOriginFromRedirect(input.redirect)
      const state: PortalState = {
        origin,
        serviceUrl: serviceUrlForOrigin(origin),
        authToken: input.authToken,
        user: input.user,
        discovered: true,
        inflight: null,
        ready: true,
        checkedAt: 0
      }
      store.set(sessionId, state)
      return state
    }

    const school = await openSchoolSession({
      redirect: input.redirect,
      username: input.username,
      password: input.password
    })
    if (!school) {
      const origin = schoolOriginFromRedirect(input.redirect)
      const state: PortalState = {
        origin,
        serviceUrl: serviceUrlForOrigin(origin),
        authToken: '',
        user: {},
        discovered: true,
        inflight: null,
        ready: false,
        message: serverT('api.portalHidden'),
        checkedAt: Date.now()
      }
      store.set(sessionId, state)
      return state
    }

    const state: PortalState = {
      origin: school.origin,
      serviceUrl: school.serviceUrl,
      authToken: school.authToken,
      user: school.user,
      discovered: true,
      inflight: null,
      ready: true,
      checkedAt: Date.now()
    }
    store.set(sessionId, state)
    return state
  })()

  bindInflight.set(sessionId, work)
  try {
    return await work
  }
  finally {
    if (bindInflight.get(sessionId) === work) bindInflight.delete(sessionId)
  }
}

/** Probe whether a restored school AuthToken is still accepted. */
async function schoolTokenAlive(state: PortalState) {
  // GET_SessionUserData was removed; GET_UserData needs the encrypted id.
  if (!state.user.IdUserEncrypted) return false
  try {
    const envelope = await schoolCall(state.serviceUrl, 'GET_UserData', {
      IdUserEncrypted: state.user.IdUserEncrypted
    }, state.authToken, 8000)
    return envelope.ResponseCode !== SchoolResult.AccessDenied
  }
  catch {
    // Network blip — keep the token; the next real call will decide.
    return true
  }
}

export async function ensurePortal(
  sessionId: string,
  redirect: string,
  saved?: { authToken?: string | null, user?: SchoolUserInfo | null }
) {
  const ready = store.get(sessionId)
  if (ready?.ready && ready.authToken) {
    const fresh = Date.now() - (ready.checkedAt || 0) < PORTAL_FRESH_MS
    if (fresh) return ready
    if (await schoolTokenAlive(ready)) {
      ready.checkedAt = Date.now()
      return ready
    }
    dropPortal(sessionId)
  }

  // Handoffs saved before SIGA's encrypted-id switch cannot call the portal: re-bind instead.
  if (saved?.authToken && saved.user?.IdUserEncrypted) {
    const restored = await bindSchool(sessionId, {
      redirect,
      authToken: saved.authToken,
      user: saved.user ?? { AuthToken: saved.authToken }
    })
    if (restored.ready && restored.authToken && await schoolTokenAlive(restored)) {
      restored.checkedAt = Date.now()
      return restored
    }
    // Dead handoff — drop and try SessionToken AutoLogin from the redirect URL.
    dropPortal(sessionId)
  }

  return bindSchool(sessionId, { redirect })
}

/** Keep the encrypted cookie handoff in sync with the in-memory school portal. */
export async function persistPortalHandoff(
  session: { data: { schoolAuthToken?: string | null, schoolUser?: SchoolUserInfo | null }, update: (data: Record<string, unknown>) => Promise<unknown> },
  portal: PortalState
) {
  if (portal.ready && portal.authToken) {
    const snap = schoolSnapshot(portal)
    if (!snap) return
    if (
      session.data.schoolAuthToken === snap.authToken
      && session.data.schoolUser?.IdUser === snap.user.IdUser
      && session.data.schoolUser?.IdSchoolYear === snap.user.IdSchoolYear
      && session.data.schoolUser?.IdUserEncrypted === snap.user.IdUserEncrypted
    ) {
      return
    }
    await session.update({
      schoolAuthToken: snap.authToken,
      schoolUser: snap.user
    })
    return
  }

  if (session.data.schoolAuthToken) {
    await session.update({ schoolAuthToken: null })
  }
}

export async function readModule(
  sessionId: string,
  redirect: string,
  moduleKey: string,
  studentId?: string | null,
  saved?: { authToken?: string | null, user?: SchoolUserInfo | null },
  part?: string | null,
  options?: { month?: string | null, subUnitId?: string | null }
) {
  const state = await ensurePortal(sessionId, redirect, saved)
  if (!state.ready || !state.authToken) {
    return emptyModule(state.message || serverT('api.portalHidden'))
  }

  try {
    switch (moduleKey) {
      case 'inicio':
        return await readHome(state, studentId)
      case 'pessoal':
        return await readProfile(state)
      case 'cartao':
        return await readWallet(state, studentId, part)
      case 'marcacoes':
        return await readBookings(state, studentId, options?.month, options?.subUnitId)
      case 'pagamentos':
        return await readPayments(state, studentId)
      case 'notificacoes':
        return await readNotifications(state, studentId)
      case 'candidaturas':
        return await readApplications(state)
      case 'ementas':
        return await readMenus(state, studentId)
      case 'portaria':
        return await readGate(state, studentId)
      default:
        return emptyModule(serverT('api.unknownModule'))
    }
  }
  catch (error) {
    return emptyModule(error instanceof Error ? error.message : serverT('api.portalOpen'))
  }
}

export async function postModule(
  sessionId: string,
  redirect: string,
  moduleKey: string,
  body: unknown,
  saved?: { authToken?: string | null, user?: SchoolUserInfo | null }
) {
  const state = await ensurePortal(sessionId, redirect, saved)
  if (!state.ready || !state.authToken) {
    return { ok: false, message: serverT('api.portalHidden'), payload: null }
  }

  if (moduleKey === 'cartao') {
    const payload = body && typeof body === 'object' ? body as { action?: string } : {}
    if (payload.action === 'createWallet') return createDigitalWallet(state, body)
    if (payload.action === 'listRefundDeposits') return listRefundDeposits(state, body)
    if (payload.action === 'refundCosts') return refundCosts(state, body)
    if (payload.action === 'requestRefund') return requestWalletRefund(state, body)
    return topUpWallet(state, body)
  }

  if (moduleKey === 'marcacoes') {
    return saveBookings(state, body)
  }

  return { ok: false, message: serverT('api.portalHidden'), payload: null }
}

export function extractStudents(payload: unknown): Student[] {
  if (payload && typeof payload === 'object' && !Array.isArray(payload) && (payload as { kind?: string }).kind === 'home') {
    return normalizeStudents((payload as { students?: unknown }).students)
  }
  return normalizeStudents(payload)
}

export function schoolSnapshot(state: PortalState | undefined) {
  if (!state?.ready) return null
  return {
    authToken: state.authToken,
    user: {
      IdUser: state.user.IdUser,
      IdUserType: state.user.IdUserType,
      IdSchool: state.user.IdSchool,
      IdSchoolYear: state.user.IdSchoolYear,
      IdProject: state.user.IdProject,
      AuthToken: state.authToken,
      IdUserEncrypted: state.user.IdUserEncrypted,
      IdUserKey: state.user.IdUserKey,
      IdUserChilds: Array.isArray(state.user.IdUserChilds) ? state.user.IdUserChilds : undefined,
      IdUserChildsEncrypted: Array.isArray(state.user.IdUserChildsEncrypted) ? state.user.IdUserChildsEncrypted : undefined,
      SchoolYearDescription: state.user.SchoolYearDescription,
      UserExtra: state.user.UserExtra
        ? {
            DisplayName: state.user.UserExtra.DisplayName,
            UserName: state.user.UserExtra.UserName,
            Email: state.user.UserExtra.Email,
            UserType: state.user.UserExtra.UserType
          }
        : null,
      MasterMenu: Array.isArray(state.user.MasterMenu)
        ? state.user.MasterMenu.map(item => ({
            Id: item.Id,
            Path: item.Path,
            Description: item.Description
          }))
        : []
    } satisfies SchoolUserInfo
  }
}

const WALLET_API = '/apis/payshopctt/Wallet'
const USER_DIRECTORY_TTL_MS = 60 * 1000
const userDirectoryCache = new WeakMap<PortalState, { at: number, rows: Promise<UserDirectoryRow[]> }>()

interface UserDirectoryRow {
  idUser: number
  encrypted: string
  key: string
  balance: Record<string, unknown> | null
}

/** Parent + children from GET_UserData: encrypted ids, ThinkPay keys and wallet balances. */
function loadUserDirectory(state: PortalState) {
  const cached = userDirectoryCache.get(state)
  if (cached && Date.now() - cached.at < USER_DIRECTORY_TTL_MS) return cached.rows
  const rows = schoolGetUserData(state).then((envelope) => {
    const data = schoolOk(envelope) && envelope.ResponseObject && typeof envelope.ResponseObject === 'object'
      ? envelope.ResponseObject as Record<string, unknown>
      : null
    if (!data) return []
    const children = Array.isArray(data.ChildUsers) ? data.ChildUsers as Array<Record<string, unknown>> : []
    return [data, ...children].map(row => ({
      idUser: Number(row.IdUser) || 0,
      encrypted: row.IdUserEncrypted != null ? String(row.IdUserEncrypted) : '',
      key: row.IdUserKey != null ? String(row.IdUserKey) : '',
      balance: row.Balance && typeof row.Balance === 'object' && !Array.isArray(row.Balance)
        ? row.Balance as Record<string, unknown>
        : null
    })).filter(row => row.idUser > 0)
  }).catch(() => [] as UserDirectoryRow[])
  userDirectoryCache.set(state, { at: Date.now(), rows })
  return rows
}

/** SIGA scopes per-user calls by IdUserEncrypted; plain IdUser now gets ACCESSDENIED. */
async function encryptedIdFor(state: PortalState, idUser: number) {
  const user = state.user
  if (!idUser || idUser === user.IdUser) {
    if (user.IdUserEncrypted) return user.IdUserEncrypted
  }
  else {
    const index = (user.IdUserChilds || []).findIndex(id => Number(id) === idUser)
    const fromLogin = index >= 0 ? user.IdUserChildsEncrypted?.[index] : undefined
    if (fromLogin) return fromLogin
  }
  const row = (await loadUserDirectory(state)).find(item => item.idUser === (idUser || user.IdUser))
  return row?.encrypted || ''
}

/**
 * Wallet balance now lives on GET_UserData rows (GET_WalletBalance* were removed).
 * Map it onto the fields views.ts already reads (AvailableBalance / ReservedBalance / HasWallet).
 */
async function walletBalanceFor(state: PortalState, idUser: number) {
  const row = (await loadUserDirectory(state)).find(item => item.idUser === idUser)
  const balance = row?.balance
  if (!balance) return null
  const types = Array.isArray(balance.BalanceTypes) ? balance.BalanceTypes as Array<Record<string, unknown>> : []
  let reserved = 0
  for (const type of types) {
    const targets = Array.isArray(type.BalanceTargets) ? type.BalanceTargets as Array<Record<string, unknown>> : []
    for (const target of targets) reserved += Number(target.ReserveAmount) || 0
  }
  return {
    ...balance,
    AvailableBalance: Number(balance.TotalBalance) || 0,
    ReservedBalance: reserved,
    HasWallet: balance.HasWallet === true
  }
}

async function walletGet(state: PortalState, method: string, idUser: number) {
  const encrypted = await encryptedIdFor(state, idUser)
  return schoolApiGet<SchoolEnvelope>(state.origin, `${WALLET_API}/${method}`, state.authToken, {
    IdUser: encrypted || undefined
  })
}

async function readHome(state: PortalState, studentId?: string | null): Promise<ModuleResult> {
  // Home stays light: greeting + selected student balance.
  // Wallets / cards / menus / bookings / notifications load on their own pages.
  const focusId = studentId ? String(studentId) : String(state.user.IdUser || '')
  const focusUserId = Number(focusId) || state.user.IdUser || 0

  const focusPayload = focusUserId ? await walletBalanceFor(state, focusUserId) : null

  const profile = {
    idUser: state.user.IdUser ?? null,
    displayName: state.user.UserExtra?.DisplayName || state.user.UserExtra?.UserName || null,
    email: state.user.UserExtra?.Email || null,
    userType: state.user.UserExtra?.UserType || null,
    schoolYear: state.user.SchoolYearDescription || null
  }

  const homeHasWallet = (() => {
    if (!focusPayload || typeof focusPayload !== 'object') return null
    const record = focusPayload as Record<string, unknown>
    const nested = record.Balance && typeof record.Balance === 'object' && !Array.isArray(record.Balance)
      ? record.Balance as Record<string, unknown>
      : record
    return typeof nested.HasWallet === 'boolean'
      ? nested.HasWallet
      : typeof record.HasWallet === 'boolean'
        ? record.HasWallet
        : null
  })()

  return {
    ok: true,
    payload: asHome({
      profile,
      focusStudentId: focusId,
      focusBalance: focusPayload,
      booking: null,
      alerts: []
    }),
    source: 'SIGAService2020/GET_UserData',
    canTopUp: walletAllowsTopUp({ hasWallet: homeHasWallet }),
    canSaveDays: true
  }
}

async function readProfile(state: PortalState): Promise<ModuleResult> {
  const userData = await schoolGetUserData(state)
  const user = {
    idUser: state.user.IdUser ?? null,
    displayName: state.user.UserExtra?.DisplayName || null,
    userName: state.user.UserExtra?.UserName || null,
    email: state.user.UserExtra?.Email || null,
    userType: state.user.UserExtra?.UserType || null,
    schoolYear: state.user.SchoolYearDescription || null,
    idSchool: state.user.IdSchool ?? null,
    idProject: state.user.IdProject ?? null
  }
  return {
    ok: true,
    payload: asProfile(user, schoolOk(userData) ? userData.ResponseObject : null),
    message: !schoolOk(userData) ? schoolMessage(userData.ResponseMessage) : undefined,
    source: 'SIGAService2020/GET_UserData',
    canTopUp: false,
    canSaveDays: false
  }
}

async function readWallet(
  state: PortalState,
  studentId?: string | null,
  part?: string | null
): Promise<ModuleResult> {
  const idUser = (studentId ? Number(studentId) || state.user.IdUser : state.user.IdUser) || 0
  const section = String(part || 'summary').toLowerCase()

  if (section === 'movements') {
    const movements = await schoolCall(state.serviceUrl, 'GET_WalletMovementsCollectionSIGA', {
      IdUser: idUser,
      IdProject: state.user.IdProject,
      IdSchoolYear: state.user.IdSchoolYear
    }, state.authToken)
    return {
      ok: true,
      payload: asWallet({
        movements: schoolOk(movements) ? movements.ResponseObject : null
      }),
      message: firstMessage(movements),
      source: 'SIGAService2020/GET_WalletMovementsCollectionSIGA',
      canTopUp: false,
      canSaveDays: false
    }
  }

  if (section === 'cards') {
    // Wallet account data moved to the payshopctt REST API (GET_UserWallets was removed).
    const [walletUser, accounts] = await Promise.all([
      walletGet(state, 'GET_UserWalletCreate', idUser),
      walletGet(state, 'GET_WalletAccountCollection', idUser)
    ])

    return {
      ok: true,
      payload: asWallet({
        wallets: [
          schoolOk(walletUser) ? walletUser.ResponseObject : null,
          schoolOk(accounts) ? accounts.ResponseObject : null
        ]
      }),
      message: firstMessage(walletUser, accounts),
      source: `${WALLET_API}/GET_UserWalletCreate`,
      canTopUp: false,
      canSaveDays: false
    }
  }

  if (section === 'units') {
    const units = await schoolCall(state.serviceUrl, 'GET_WalletUnits_ByUser', {
      IdUser: idUser,
      idProject: state.user.IdProject,
      IdProject: state.user.IdProject
    }, state.authToken)
    return {
      ok: true,
      payload: asWallet({
        units: schoolOk(units) ? units.ResponseObject : null
      }),
      message: firstMessage(units),
      source: 'SIGAService2020/GET_WalletUnits_ByUser',
      canTopUp: false,
      canSaveDays: false
    }
  }

  const balancePayload = await walletBalanceFor(state, idUser)
  const walletMeta = await loadWalletMeta(state, idUser, balancePayload)

  return {
    ok: true,
    payload: asWallet({
      balance: balancePayload,
      student: null,
      hasWallet: walletMeta.hasWallet,
      canCreateWallet: walletMeta.canCreateWallet,
      createDraft: walletMeta.createDraft,
      echelonOptions: walletMeta.echelonOptions,
      accountState: walletMeta.accountState,
      accountBlocked: walletMeta.accountBlocked
    }),
    message: walletMeta.message,
    source: 'SIGAService2020/GET_UserData',
    canTopUp: walletMeta.canTopUp,
    canSaveDays: false
  }
}

async function loadWalletMeta(
  state: PortalState,
  idUser: number,
  balancePayload: unknown
) {
  const hasWalletFromBalance = (() => {
    if (!balancePayload || typeof balancePayload !== 'object') return null
    const record = balancePayload as Record<string, unknown>
    const nested = record.Balance && typeof record.Balance === 'object' && !Array.isArray(record.Balance)
      ? record.Balance as Record<string, unknown>
      : record
    return typeof nested.HasWallet === 'boolean'
      ? nested.HasWallet
      : typeof record.HasWallet === 'boolean'
        ? record.HasWallet
        : null
  })()

  const [walletUser, accounts, canCreate, echelons] = await Promise.all([
    walletGet(state, 'GET_UserWalletCreate', idUser).catch(() => null),
    walletGet(state, 'GET_WalletAccountCollection', idUser).catch(() => null),
    // Official webapp passes a bare IdUser.
    schoolCall(state.serviceUrl, 'GET_CanCreateWallet', idUser, state.authToken).catch(() => null),
    schoolCall(state.serviceUrl, 'GET_WalletEchelonEnum', {}, state.authToken).catch(() => null)
  ])

  const draft = walletUser && schoolOk(walletUser) ? asWalletCreateDraft(walletUser.ResponseObject) : null
  const blocked = accounts && schoolOk(accounts) ? accountCollectionBlocked(accounts.ResponseObject) : false
  const draftHasWallet = Boolean(walletUser && schoolOk(walletUser) && walletId((walletUser.ResponseObject as { Id?: unknown } | null)?.Id))
  const canCreateWallet = (() => {
    if (blocked) return false
    if (hasWalletFromBalance === true || draftHasWallet) return false
    if (canCreate && schoolOk(canCreate) && typeof canCreate.ResponseObject === 'boolean') {
      return canCreate.ResponseObject
    }
    return hasWalletFromBalance === false
  })()

  const hasWallet = hasWalletFromBalance === true || draftHasWallet
  const accountState = draft?.idEnumAccountState ?? null
  const canTopUp = walletAllowsTopUp({
    hasWallet,
    accountState,
    accountBlocked: blocked
  })

  return {
    hasWallet,
    canCreateWallet,
    createDraft: draft,
    echelonOptions: echelons && schoolOk(echelons) ? asWalletEchelons(echelons.ResponseObject) : [],
    accountState,
    accountBlocked: blocked,
    canTopUp,
    message: firstMessage(
      ...(walletUser ? [walletUser] : []),
      ...(accounts ? [accounts] : []),
      ...(canCreate ? [canCreate] : [])
    )
  }
}

async function readBookings(
  state: PortalState,
  studentId?: string | null,
  month?: string | null,
  subUnitId?: string | null
): Promise<ModuleResult> {
  const idUser = studentId ? Number(studentId) || state.user.IdUser || 0 : state.user.IdUser || 0
  const monthKey = normalizeMonth(month)
  const monthDate = formatPortalDay(`${monthKey}-01`)

  const encrypted = await encryptedIdFor(state, idUser)
  const unitsEnvelope = await schoolCall(state.serviceUrl, 'GET_UserUnits', {
    IdUserEncrypted: encrypted,
    UserToken: ''
  }, state.authToken)

  const subUnits = extractBookingSubUnits(schoolOk(unitsEnvelope) ? unitsEnvelope.ResponseObject : null)
  if (!subUnits.length) {
    return {
      ok: true,
      payload: asBookings({
        studentId: String(idUser),
        month: monthKey,
        subUnits: [],
        selectedSubUnitId: null,
        calendar: null,
        mode: 'days',
        canEdit: false
      }),
      message: !schoolOk(unitsEnvelope) ? schoolMessage(unitsEnvelope.ResponseMessage) : undefined,
      source: 'SIGAService2020/GET_UserUnits',
      canTopUp: false,
      canSaveDays: false
    }
  }

  const selected = pickBookingSubUnit(subUnits, subUnitId)
  // Official maps type 7 → 2 (generic day calendar).
  let calendarType = Number(selected.calendarType || 2)
  if (calendarType === 7) calendarType = 2

  if (calendarType === 4 || calendarType === 5) {
    const calendar = await schoolCall(state.serviceUrl, 'GET_CAF_UserPickPeriods', {
      IdUsersEncrypted: [encrypted],
      IdSubUnit: Number(selected.id),
      IdSchoolGrade: -1,
      IdSchool: -1,
      IdPeriod: -1,
      Date: monthDate
    }, state.authToken)

    return {
      ok: true,
      payload: asBookings({
        studentId: String(idUser),
        month: monthKey,
        subUnits,
        selectedSubUnitId: selected.id,
        calendar: schoolOk(calendar) ? calendar.ResponseObject : null,
        mode: 'periods',
        canEdit: true
      }),
      message: !schoolOk(calendar) ? schoolMessage(calendar.ResponseMessage) : undefined,
      source: 'SIGAService2020/GET_CAF_UserPickPeriods',
      canTopUp: false,
      canSaveDays: schoolOk(calendar)
    }
  }

  if (calendarType === 6) {
    const yearCalendar = await schoolCall(state.serviceUrl, 'GET_Year_UserPickPeriods', {
      IdUserEncrypted: encrypted,
      IdSubUnit: Number(selected.id)
    }, state.authToken)
    const payload = schoolOk(yearCalendar) ? yearCalendar.ResponseObject : null
    const canEdit = payload && typeof payload === 'object'
      ? (payload as { HasPermission?: boolean }).HasPermission !== false
      : false
    return {
      ok: true,
      payload: asBookings({
        studentId: String(idUser),
        month: monthKey,
        subUnits,
        selectedSubUnitId: selected.id,
        calendar: payload,
        mode: 'periods',
        canEdit
      }),
      message: !schoolOk(yearCalendar) ? schoolMessage(yearCalendar.ResponseMessage) : undefined,
      source: 'SIGAService2020/GET_Year_UserPickPeriods',
      canTopUp: false,
      canSaveDays: canEdit
    }
  }

  // Type 2 (default meal day picks): resolve school then CalendarGeneric.
  const schoolMeta = await resolveBookingSchoolMeta(state, encrypted, Number(selected.id), monthDate)
  const idSchool = schoolMeta.idSchool
  const dayCalendar = await schoolApiGet<SchoolEnvelope>(state.origin, '/apis/requisitions/CalendarGeneric', state.authToken, {
    IdUserEncrypted: encrypted,
    IdSubUnit: Number(selected.id),
    Date: monthDate,
    UserToken: '',
    IdSchool: idSchool
  })

  if (schoolOk(dayCalendar) && dayCalendar.ResponseObject) {
    const collection = dayCalendar.ResponseObject as Record<string, unknown>
    const buckets = Array.isArray(collection.UserPickerDaysCollection)
      ? collection.UserPickerDaysCollection as Array<Record<string, unknown>>
      : []
    const userPick = buckets.find(item => Number(item.IdSubUnit) === Number(selected.id)) || buckets[0] || null
    const locked = Boolean(collection.IsLocked)
    return {
      ok: true,
      payload: asBookings({
        studentId: String(idUser),
        month: monthKey,
        subUnits,
        selectedSubUnitId: selected.id,
        calendar: collection,
        mode: 'days',
        canEdit: !locked,
        plates: schoolMeta.plates,
        userPick: userPick
          ? { ...userPick, IdSchool: Number((userPick as { IdSchool?: number }).IdSchool) || idSchool }
          : { IdSubUnit: Number(selected.id), IdUser: idUser, IdUserEncrypted: encrypted, IdSchool: idSchool }
      }),
      message: schoolMessage(dayCalendar.ResponseMessage) || undefined,
      source: '/apis/requisitions/CalendarGeneric',
      canTopUp: false,
      canSaveDays: !locked
    }
  }

  return {
    ok: true,
    payload: asBookings({
      studentId: String(idUser),
      month: monthKey,
      subUnits,
      selectedSubUnitId: selected.id,
      calendar: null,
      mode: 'days',
      canEdit: false,
      plates: schoolMeta.plates,
      userPick: null
    }),
    message: schoolMessage(
      (dayCalendar as SchoolEnvelope)?.ResponseMessage
      || (typeof dayCalendar === 'object' && dayCalendar && 'text' in dayCalendar
        ? String((dayCalendar as { text?: string }).text || '')
        : '')
    ) || serverT('api.incomplete'),
    source: '/apis/requisitions/CalendarGeneric',
    canTopUp: false,
    canSaveDays: false
  }
}

async function resolveBookingSchoolMeta(
  state: PortalState,
  encrypted: string,
  idSubUnit: number,
  monthDate: string
): Promise<{ idSchool: number, plates: BookingPlate[] }> {
  const plates = await schoolCall(
    state.serviceUrl,
    'GET_ProjectAndUserPlates',
    {
      IdUserEncrypted: encrypted,
      Date: monthDate,
      ReturnUserPlates: true,
      UserToken: '',
      IdSubUnit: idSubUnit
    },
    state.authToken
  )
  let idSchool = Number(state.user.IdSchool) || 0
  let plateOptions: BookingPlate[] = []
  if (schoolOk(plates)) {
    const payload = plates.ResponseObject
    plateOptions = extractPlatesFromUnknown(payload)
    const schools = payload && typeof payload === 'object' && !Array.isArray(payload)
      && Array.isArray((payload as { SchoolCollection?: unknown[] }).SchoolCollection)
      ? (payload as { SchoolCollection: Array<{ IdSchool?: number }> }).SchoolCollection
      : []
    const first = schools.find(item => Number(item.IdSchool) > 0) || schools[0]
    if (first?.IdSchool != null && Number(first.IdSchool) > 0) {
      idSchool = Number(first.IdSchool)
    }
  }
  return { idSchool, plates: plateOptions }
}

async function readPayments(state: PortalState, studentId?: string | null): Promise<ModuleResult> {
  const idUser = (studentId ? Number(studentId) || state.user.IdUser : state.user.IdUser) || 0
  // Official parent screen uses GET_Faturas (GET_TC_Faturas answers "aluno não encontrado";
  // GET_TC_Pagamentos only lists payment methods, not payments).
  const invoices = await schoolCall(state.serviceUrl, 'GET_Faturas', {
    IdUser: idUser,
    IdSchoolYear: state.user.IdSchoolYear,
    IdProject: state.user.IdProject,
    IdComprovativoHeader: null
  }, state.authToken)

  const documents = schoolOk(invoices) && invoices.ResponseObject && typeof invoices.ResponseObject === 'object'
    ? (invoices.ResponseObject as { Documento?: unknown }).Documento
    : null
  const items = (Array.isArray(documents) ? documents as Array<Record<string, unknown>> : [])
    .map(invoiceItem)

  return {
    ok: true,
    payload: { kind: 'list', titleKey: 'modules.pagamentos.label', items: items.slice(0, 60) },
    // NODATA just means no invoices yet — not an error worth showing.
    message: invoices.ResponseCode === SchoolResult.NoData ? undefined : firstMessage(invoices),
    source: 'SIGAService2020/GET_Faturas',
    canTopUp: false,
    canSaveDays: false
  }
}

function invoiceItem(doc: Record<string, unknown>, index: number) {
  const text = (value: unknown) => value == null ? '' : String(value).trim()
  const paidOn = text(doc.DataPagamento)
  const dueOn = text(doc.DataLimitePagamento)
  const toPay = Number(String(doc.ValorAPagar ?? '').replace(',', '.')) || 0
  const paid = Boolean(paidOn) && !(toPay > 0)
  const units = doc.Detalhes && typeof doc.Detalhes === 'object'
    ? (doc.Detalhes as { Unidade?: Array<{ Descricao?: unknown }> }).Unidade
    : null
  const what = Array.isArray(units)
    ? [...new Set(units.map(unit => text(unit.Descricao)).filter(Boolean))].join(', ')
    : ''
  return {
    id: text(doc.IdComprovativoHeader) || String(index),
    title: [text(doc.Descricao) || serverT('modules.pagamentos.label'), text(doc.Codigo)].filter(Boolean).join(' '),
    subtitle: [text(doc.DataEmissao), what].filter(Boolean).join(' · ') || undefined,
    meta: paid
      ? `${serverT('payments.paid')} ${paidOn}`
      : [serverT('payments.toPay'), dueOn ? `· ${serverT('payments.dueDate')} ${dueOn}` : ''].filter(Boolean).join(' '),
    amount: text(paid ? doc.ValorTotal : (doc.ValorAPagar || doc.ValorTotal)) || null,
    tone: paid ? 'success' as const : 'warning' as const
  }
}

async function readNotifications(state: PortalState, studentId?: string | null): Promise<ModuleResult> {
  // GetUserNotifications was removed; the official app lists per user over a date range.
  const idUser = (studentId ? Number(studentId) : 0) || state.user.IdUserChilds?.[0] || state.user.IdUser
  const end = new Date()
  const start = new Date(end.getTime() - 365 * 24 * 60 * 60 * 1000)
  const data = await schoolApiGet<SchoolEnvelope>(state.origin, '/apis/communications/UserNotifications/GetNotificationsByIdsUser', state.authToken, {
    idUser,
    startDate: start.toISOString().slice(0, 10),
    endDate: end.toISOString().slice(0, 10)
  })
  return {
    ok: true,
    payload: asList('modules.notificacoes.label', schoolOk(data) ? data.ResponseObject : data),
    message: data && 'ResponseCode' in data ? firstMessage(data) : undefined,
    source: '/apis/communications',
    canTopUp: false,
    canSaveDays: false
  }
}

async function readApplications(state: PortalState): Promise<ModuleResult> {
  const idProject = Number(state.user.IdProject) || 0
  if (!idProject) {
    return {
      ok: true,
      payload: asList('modules.candidaturas.label', []),
      message: serverT('api.portalHidden'),
      source: '/apis/candidaturas',
      canTopUp: false,
      canSaveDays: false
    }
  }

  // Official webapp now calls ListaCandidaturas/{boolean}; the project id is rejected.
  const data = await schoolApiGet<SchoolEnvelope>(state.origin, '/apis/candidaturas/ListaCandidaturas/false', state.authToken)
  const errorMessage = applicationErrorMessage(data)
  const rows = data && typeof data === 'object' && 'ResponseCode' in data
    ? (schoolOk(data) ? data.ResponseObject : [])
    : data
  return {
    ok: true,
    payload: asList('modules.candidaturas.label', errorMessage ? [] : rows),
    message: errorMessage || undefined,
    source: '/apis/candidaturas/ListaCandidaturas/false',
    canTopUp: false,
    canSaveDays: false
  }
}

function applicationErrorMessage(data: unknown): string | null {
  if (data == null) return null
  if (typeof data === 'string') {
    const text = data.trim()
    return text && /not valid|error|erro|invalid/i.test(text) ? cleanMessage(text) : null
  }
  if (typeof data !== 'object' || Array.isArray(data)) return null
  const record = data as Record<string, unknown>
  if (typeof record.message === 'string' && record.message.trim()) return cleanMessage(record.message)
  if (typeof record.title === 'string' && /not valid|error|erro|invalid/i.test(record.title)) {
    return cleanMessage(record.title)
  }
  if (typeof record.text === 'string' && record.text.trim()) return cleanMessage(record.text)
  if (record.errors && typeof record.errors === 'object') {
    for (const value of Object.values(record.errors as Record<string, unknown>)) {
      const first = Array.isArray(value) ? value[0] : value
      if (typeof first === 'string' && first.trim()) return cleanMessage(first)
    }
  }
  return null
}

async function readMenus(state: PortalState, studentId?: string | null): Promise<ModuleResult> {
  const idUser = studentId ? Number(studentId) || state.user.IdUser || 0 : state.user.IdUser || 0
  const envelope = await schoolCall(state.serviceUrl, 'GET_Year_UserFirmsMenus', {
    IdUser: idUser,
    IdSubUnit: -1
  }, state.authToken)
  return {
    ok: true,
    payload: asMenus({
      studentId: String(idUser),
      payload: schoolOk(envelope) ? envelope.ResponseObject : null
    }),
    message: !schoolOk(envelope) ? schoolMessage(envelope.ResponseMessage) : undefined,
    source: 'SIGAService2020/GET_Year_UserFirmsMenus',
    canTopUp: false,
    canSaveDays: false
  }
}

async function saveBookings(state: PortalState, body: unknown) {
  const payload = (body && typeof body === 'object' ? body : {}) as {
    mode?: 'days' | 'periods'
    studentId?: string | number | null
    subUnitId?: string | number | null
    userPick?: Record<string, unknown> | null
    plates?: Array<Record<string, unknown>> | null
    picks?: Array<{
      idPeriod?: number
      date?: string
      selected?: boolean
      initialRequisition?: number
      raw?: Record<string, unknown>
    }>
  }
  const idUser = payload.studentId ? Number(payload.studentId) || state.user.IdUser || 0 : state.user.IdUser || 0
  const idSubUnit = Number(payload.subUnitId)
  const picks = Array.isArray(payload.picks) ? payload.picks : []
  if (!idUser || !idSubUnit || !picks.length) {
    return { ok: false, message: serverT('api.incomplete'), payload: null }
  }

  if (payload.mode !== 'periods') {
    const shell = (payload.userPick && typeof payload.userPick === 'object')
      ? payload.userPick as Record<string, unknown>
      : {}
    const plateOptions = Array.isArray(shell.UserPlates) && shell.UserPlates.length
      ? shell.UserPlates as Array<Record<string, unknown>>
      : Array.isArray(payload.plates)
        ? payload.plates as Array<Record<string, unknown>>
        : []

    const idSchool = Number(shell.IdSchool || state.user.IdSchool || 0)
    if (!(idSchool > 0)) {
      return { ok: false, message: serverT('api.incomplete'), payload: null }
    }

    const invoiceLocked = Boolean(shell.IsRequisitionLockedByInvoice)
    const defaultPlate = plateOptions.find(plate => plate.Disabled !== true && Number(plate.IdPlate ?? plate.id) > 0)
      || plateOptions.find(plate => Number(plate.IdPlate ?? plate.id) > 0)
      || null
    // Free days come back as -1 from CalendarGeneric; treat negatives as "unset".
    const schoolLabel = (() => {
      const days = Array.isArray(shell.UserPickDays) ? shell.UserPickDays as Array<Record<string, unknown>> : []
      for (const day of days) {
        const name = String(day.SchoolRequisition || day.SchoolAttendance || '').trim()
        if (name) return name
      }
      return ''
    })()

    const userPickDays = picks.map((pick) => {
      const date = String(pick.date || '')
      // Official formats with dayjs `DD-MM-YYYY`.
      const portalDate = toPortalBookingDate(date) || toPortalBookingDate(String(pick.raw?.Date || ''))
      const raw = pick.raw || {}
      const initial = Number(pick.initialRequisition ?? raw.InitialRequisition ?? raw.Requisition ?? 0)
      const wasBooked = initial === 4 || initial === 6
      // Official calendar states: free→4/6, booked→5 cancel, newly booked→0 undo.
      let requisition = 0
      let withFine = Boolean(raw.RequisitionWithFine)
      if (pick.selected) {
        withFine = withFine || fineWindowStarted(raw.FineStartDate, raw.FineValue)
        requisition = withFine ? 6 : 4
      }
      else if (wasBooked) {
        requisition = 5
      }

      let idPlate = positiveId(raw.IdPlate, positiveId(raw.InitialIdPlate, 0))
      // Official always stamps SelectedPlate.IdPlate when confirming a meal day.
      if ((pick.selected || requisition === 4 || requisition === 6) && !(idPlate > 0) && defaultPlate) {
        idPlate = positiveId(defaultPlate.IdPlate ?? defaultPlate.id, 0)
      }

      const familyValue = raw.InitialFamilyValue ?? raw.FamilyValue
      // Match official SetUserPickDays day shape (no PlateValue / extra period fields).
      return {
        IdSubUnit: positiveId(raw.IdSubUnit, idSubUnit),
        IdSchoolAttendance: positiveId(raw.IdSchoolAttendance, idSchool),
        SchoolAttendance: String(raw.SchoolAttendance || schoolLabel || ''),
        // Official sets IdSchoolRequisition = selected school when booking.
        IdSchoolRequisition: positiveId(raw.IdSchoolRequisition, idSchool),
        SchoolRequisition: String(raw.SchoolRequisition || schoolLabel || ''),
        IdUserSchool: nonNegId(raw.IdUserSchool, 0),
        Date: portalDate,
        IdRequisition: nonNegId(raw.InitialIdRequisition ?? raw.IdRequisition, 0),
        Requisition: requisition,
        IsRequisitionLocked: invoiceLocked,
        IdAttendance: nonNegId(raw.InitialIdAttendance ?? raw.IdAttendance, 0),
        Attendance: nonNegId(raw.Attendance ?? raw.InitialAttendance, 0),
        IsAttendanceLocked: invoiceLocked,
        IdPlate: idPlate,
        IdUserEchelon: nonNegId(raw.InitialIdUserEchelon ?? raw.IdUserEchelon, 0),
        Echelon: raw.InitialEchelon != null || raw.Echelon != null
          ? String(raw.InitialEchelon ?? raw.Echelon ?? '').trim()
          : '',
        FamilyValue: familyValue == null || familyValue === '' ? null : String(familyValue).trim(),
        FineValue: Number(raw.FineValue ?? 0) || 0,
        LimitPickTime: raw.LimitPickTime != null ? String(raw.LimitPickTime) : '',
        FineStartDate: raw.FineStartDate != null ? String(raw.FineStartDate) : '',
        FineLimitReached: Boolean(raw.FineLimitReached),
        RequisitionWithFine: withFine || requisition === 6,
        IsRequisitionLockedByInvoice: Boolean(raw.IsRequisitionLockedByInvoice),
        IsAttendanceLockedByInvoice: Boolean(raw.IsAttendanceLockedByInvoice),
        SetRequisition: true,
        SetAttendance: false,
        IdUser: positiveId(raw.IdUser, idUser)
      }
    }).filter(item => item.Date)

    if (!userPickDays.length) {
      return { ok: false, message: serverT('api.incomplete'), payload: null }
    }

    const hasRealPlates = plateOptions.some(plate => Number(plate.IdPlate ?? plate.id) > 0)
    const bookingWithoutPlate = hasRealPlates && userPickDays.some(day =>
      (day.Requisition === 4 || day.Requisition === 6) && !(Number(day.IdPlate) > 0)
    )
    if (bookingWithoutPlate) {
      return { ok: false, message: serverT('bookings.needPlate'), payload: null }
    }

    // Calendar_UserPick schema is additionalProperties:false — never spread the GET shell.
    const wrapper: Record<string, unknown> = {
      IdUser: idUser,
      IdUserEncrypted: typeof shell.IdUserEncrypted === 'string' && shell.IdUserEncrypted
        ? shell.IdUserEncrypted
        : await encryptedIdFor(state, idUser),
      IdSubUnit: idSubUnit,
      IdSchool: idSchool,
      UserToken: typeof shell.UserToken === 'string' ? shell.UserToken : '',
      UserPickDays: userPickDays
    }
    if (shell.Name != null) wrapper.Name = String(shell.Name)
    if (shell.StartDate != null) wrapper.StartDate = String(shell.StartDate)
    if (shell.EndDate != null) wrapper.EndDate = String(shell.EndDate)
    if (shell.BalanceAccount != null) wrapper.BalanceAccount = String(shell.BalanceAccount)
    if (shell.DebitAccount != null) wrapper.DebitAccount = String(shell.DebitAccount)
    if (shell.DateLastPenalty != null) wrapper.DateLastPenalty = String(shell.DateLastPenalty)
    if (plateOptions.length) {
      wrapper.UserPlates = plateOptions.map(plate => ({
        IdPlate: Number(plate.IdPlate ?? plate.id ?? 0) || 0,
        Plate: plate.Plate != null || plate.name != null ? String(plate.Plate ?? plate.name) : null,
        ShortPlate: plate.ShortPlate != null || plate.shortName != null
          ? String(plate.ShortPlate ?? plate.shortName)
          : null,
        StartPeriod: plate.StartPeriod != null ? String(plate.StartPeriod) : null,
        EndPeriod: plate.EndPeriod != null ? String(plate.EndPeriod) : null
      })).filter(plate => plate.IdPlate > 0)
    }
    if (shell.Balance && typeof shell.Balance === 'object' && !Array.isArray(shell.Balance)) {
      const balance = shell.Balance as Record<string, unknown>
      wrapper.Balance = {
        HasWallet: Boolean(balance.HasWallet),
        LimitValue: Number(balance.LimitValue ?? 0) || 0,
        LimitNumber: Number(balance.LimitNumber ?? 0) || 0,
        Balance: Number(balance.Balance ?? 0) || 0,
        ReservedBalance: Number(balance.ReservedBalance ?? 0) || 0,
        AvailableBalance: Number(balance.AvailableBalance ?? 0) || 0,
        CreditBalance: Number(balance.CreditBalance ?? 0) || 0
      }
    }

    const envelope = await schoolApiPost<SchoolEnvelope>(
      state.origin,
      '/apis/requisitions/CalendarGeneric',
      state.authToken,
      [wrapper]
    )

    if (!envelope || typeof envelope !== 'object' || !('ResponseCode' in envelope)) {
      return {
        ok: false,
        message: calendarPostError(envelope) || serverT('api.refused'),
        payload: envelope
      }
    }

    const code = Number((envelope as SchoolEnvelope).ResponseCode)
    const limited = Boolean(
      envelope.ResponseObject
      && typeof envelope.ResponseObject === 'object'
      && (envelope.ResponseObject as { hasReachTheSchoolScheLimit?: boolean }).hasReachTheSchoolScheLimit
    )

    if (code === SchoolResult.AccessDenied) {
      return {
        ok: false,
        needRelogin: true,
        message: schoolMessage(envelope.ResponseMessage) || serverT('api.signIn'),
        payload: envelope.ResponseObject
      }
    }

    return {
      ok: code === SchoolResult.Success && !limited,
      message: schoolMessage(envelope.ResponseMessage)
        || (limited ? serverT('bookings.limitReached') : '')
        || (code === SchoolResult.Success ? '' : serverT('module.bookingUnconfirmed')),
      payload: envelope.ResponseObject
    }
  }

  const periods = picks
    .map((pick) => {
      const date = String(pick.date || '')
      const portalDate = periodDateIso(date)
      if (!portalDate || pick.idPeriod == null) return null
      return {
        IdPeriod: Number(pick.idPeriod),
        PeriodDate: portalDate,
        IsSelected: Boolean(pick.selected)
      }
    })
    .filter((item): item is { IdPeriod: number, PeriodDate: string, IsSelected: boolean } => Boolean(item))

  if (!periods.length) {
    return { ok: false, message: serverT('api.incomplete'), payload: null }
  }

  // Official PeriodPicksToSave: encrypted user, ISO dates, digital voucher on.
  const envelope = await schoolCall(state.serviceUrl, 'SET_PH_UsersPeriodsPicks', [{
    IdUserEncrypted: await encryptedIdFor(state, idUser),
    IdSubUnit: idSubUnit,
    UseDigitalVoucher: true,
    Periods: periods
  }], state.authToken)

  const saved = schoolOk(envelope) && envelope.ResponseCode === SchoolResult.Success
  return {
    ok: saved,
    message: schoolMessage(envelope.ResponseMessage) || (saved ? '' : serverT('module.bookingUnconfirmed')),
    payload: envelope.ResponseObject
  }
}

function extractBookingSubUnits(payload: unknown) {
  const root = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : null
  const units = Array.isArray(root?.Units) ? root.Units as Array<Record<string, unknown>> : []
  const out: Array<{ id: string, name: string, unitName: string, unitId: string, calendarType?: number }> = []
  for (const unit of units) {
    const unitName = String(unit.Description || unit.Name || unit.Unit || unit.IdUnit || '')
    const unitId = String(unit.IdUnit ?? unit.Id ?? '')
    const subs = Array.isArray(unit.SubUnits) ? unit.SubUnits as Array<Record<string, unknown>> : []
    for (const sub of subs) {
      const id = String(sub.IdSubUnit ?? sub.Id ?? '')
      if (!id || id === '0') continue
      const calendarType = Number(
        sub.IdCalendarTypeRequisition
        ?? sub.CalendarType
        ?? sub.IdCalendarType
        ?? unit.IdCalendarTypeRequisition
        ?? 2
      )
      out.push({
        id,
        name: String(sub.Description || sub.SubUnit || sub.Name || id),
        unitName,
        unitId,
        calendarType: Number.isFinite(calendarType) ? calendarType : 2
      })
    }
  }
  return out
}

function foldSubUnitName(value: string) {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
}

function isLunchSubUnit(name: string) {
  const folded = foldSubUnitName(name)
  return folded.includes('almoco') && !folded.includes('pequeno')
}

/** Prefer Almoço when the client has not picked a subunit yet. */
function pickBookingSubUnit<T extends { id: string, name: string }>(
  subUnits: T[],
  subUnitId?: string | null
): T {
  if (subUnitId) {
    const explicit = subUnits.find(item => item.id === String(subUnitId))
    if (explicit) return explicit
  }
  return subUnits.find(item => isLunchSubUnit(item.name)) || subUnits[0]
}

function normalizeMonth(value?: string | null) {
  if (value && /^\d{4}-\d{2}$/.test(value)) return value
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

async function readGate(state: PortalState, studentId?: string | null): Promise<ModuleResult> {
  const envelope = await schoolCall(state.serviceUrl, 'GET_RequestManagement_userEE', {
    ParamIdUser: state.user.IdUser,
    ParamIdProject: state.user.IdProject,
    ParamIdSchoolYear: state.user.IdSchoolYear,
    ParamIsActive: true,
    ParamIdEducando: studentId ? Number(studentId) || null : null
  }, state.authToken)
  return {
    ok: true,
    payload: asList('modules.portaria.label', schoolOk(envelope) ? envelope.ResponseObject : null),
    message: !schoolOk(envelope) ? schoolMessage(envelope.ResponseMessage) : undefined,
    source: 'SIGAService2020/GET_RequestManagement_userEE',
    canTopUp: false,
    canSaveDays: false
  }
}

async function createDigitalWallet(state: PortalState, body: unknown) {
  const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const idUser = payload.studentId ? Number(payload.studentId) || state.user.IdUser || 0 : state.user.IdUser || 0
  if (!idUser) return { ok: false, message: serverT('api.incomplete'), payload: null }

  const accepted = payload.acceptedTerms === true
  if (!accepted) {
    return { ok: false, message: serverT('api.incomplete'), payload: null }
  }

  const draftEnvelope = await walletGet(state, 'GET_UserWalletCreate', idUser)
  if (!schoolOk(draftEnvelope) || !draftEnvelope.ResponseObject) {
    return {
      ok: false,
      message: schoolMessage(draftEnvelope.ResponseMessage) || serverT('api.portalHidden'),
      payload: null
    }
  }

  const draft = asWalletCreateDraft(draftEnvelope.ResponseObject)
  const base = draftEnvelope.ResponseObject as Record<string, unknown>
  const charge = base.EducationCharge && typeof base.EducationCharge === 'object' && !Array.isArray(base.EducationCharge)
    ? base.EducationCharge as Record<string, unknown>
    : {}

  const studentName = String(payload.studentName || draft?.studentName || '').trim()
  const eeName = String(payload.eeName || draft?.eeName || '').trim()
  const eeNif = String(payload.eeNif || draft?.eeNif || '').replace(/\D/g, '')
  const eeDocNumber = String(payload.eeDocNumber || draft?.eeDocNumber || '').trim()
  const email = String(payload.eeEmail || draft?.eeEmail || state.user.UserExtra?.Email || '').trim()
  const postal = String(payload.eePostalCode || draft?.eePostalCode || '').replace(/\D/g, '')
  const postalExt = String(payload.eePostalExt || draft?.eePostalExt || '').replace(/\D/g, '')
  const birthDate = portalWalletDate(payload.studentBirthDate || draft?.studentBirthDate)
  const expiryDate = portalWalletDate(payload.eeExpiryDate || draft?.eeExpiryDate)
  const eeDocumentType = optionNumber(payload.eeDocumentType, draft?.eeDocumentType ?? 2)
  const studentEchelon = optionNumber(payload.studentEchelon, draft?.studentEchelon ?? 0)
  const studentNif = String(payload.studentNif || draft?.studentNif || '999999990').replace(/\D/g, '') || '999999990'

  if (!studentName || !eeName || !eeNif || !eeDocNumber || !email || !birthDate || !expiryDate) {
    return { ok: false, message: serverT('api.incomplete'), payload: null }
  }
  if (postal.length !== 4 || postalExt.length !== 3) {
    return { ok: false, message: serverT('api.incomplete'), payload: null }
  }

  // Official webapp builds a flat DTO — it does not resubmit the whole GET_UserWalletCreate payload.
  const walletUser = {
    // Wallet Id is an encrypted string on the payshopctt API.
    Id: walletId(base.Id ?? draft?.id) || 0,
    IdUser: Number(draft?.idUser ?? base.IdUser ?? idUser) || idUser,
    IdUserSIGA: Number(draft?.idUserSiga ?? base.IdUserSIGA ?? 0) || 0,
    UserSIGAName: String(draft?.userSigaName ?? base.UserSIGAName ?? studentName),
    IdWalletCorporateInstitution: Number(draft?.idWalletCorporateInstitution ?? base.IdWalletCorporateInstitution ?? 0) || 0,
    IdWalletInstitution: Number(draft?.idWalletInstitution ?? base.IdWalletInstitution ?? 0) || 0,
    IdEnumAccountState: Number(draft?.idEnumAccountState ?? base.IdEnumAccountState ?? 0) || 0,
    IdEnumAccountType: Number(draft?.idEnumAccountType ?? base.IdEnumAccountType ?? 0) || 0,
    DocumentTypeList: Array.isArray(base.DocumentTypeList) ? base.DocumentTypeList : [],
    CanRequestClose: false,
    DateCreate: '',
    HasCloseRequest: false,
    User: {
      Name: studentName,
      BirthDate: birthDate,
      VatNumber: studentNif,
      IdEnumEchelon: studentEchelon,
      SchoolGrade: '',
      SchoolClass: ''
    },
    EducationCharge: {
      IdUserSIGA: Number(draft?.idUserSiga ?? charge.IdUserSIGA ?? base.IdUserSIGA ?? 0) || 0,
      Name: eeName,
      IdEnumDocumentType: eeDocumentType || 2,
      DocNumber: eeDocNumber,
      VatNumber: eeNif,
      Address: String(payload.eeAddress || draft?.eeAddress || '').trim(),
      PostalCode: postal,
      PostalCodeExtension: postalExt,
      City: String(payload.eeCity || draft?.eeCity || '').trim(),
      ExpiryDate: expiryDate,
      Email: email
    }
  }

  const envelope = await schoolApiPost<SchoolEnvelope>(state.origin, `${WALLET_API}/SET_WalletUser`, state.authToken, walletUser)
  return {
    ok: envelope.ResponseCode === SchoolResult.Success,
    message: schoolMessage(envelope.ResponseMessage),
    payload: envelope.ResponseObject
  }
}

/** Nuxt UI Select may emit `{ label, value }` instead of the bare value. */
function optionNumber(value: unknown, fallback = 0) {
  if (value && typeof value === 'object' && !Array.isArray(value) && 'value' in (value as object)) {
    return Number((value as { value: unknown }).value ?? fallback) || fallback
  }
  const num = Number(value ?? fallback)
  return Number.isFinite(num) ? num : fallback
}

/** Official wallet forms use DD-MM-YYYY. */
function portalWalletDate(value: unknown) {
  if (value == null || value === '') return ''
  const raw = String(value).trim()
  if (/^\d{2}-\d{2}-\d{4}$/.test(raw)) return raw
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (iso) return `${iso[3]}-${iso[2]}-${iso[1]}`
  const slash = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
  if (slash) return `${slash[1]}-${slash[2]}-${slash[3]}`
  const parsed = Date.parse(raw)
  if (!Number.isNaN(parsed)) {
    const date = new Date(parsed)
    return `${String(date.getDate()).padStart(2, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${date.getFullYear()}`
  }
  return ''
}

/** Official SIGA payment-method enum used by wallet load / email-reference calls. */
const WalletPaymentMethod = {
  Multibanco: 1,
  Payshop: 2,
  MBWay: 3
} as const

async function topUpWallet(state: PortalState, body: unknown) {
  const payload = (body && typeof body === 'object' ? body : {}) as {
    metodo?: string
    valor?: number
    email?: string
    telemovel?: string
    studentId?: string | null
  }

  const idUser = payload.studentId ? Number(payload.studentId) || state.user.IdUser : state.user.IdUser
  if (!idUser) {
    return { ok: false, message: serverT('api.incomplete'), payload: null }
  }

  const method = String(payload.metodo || 'mbway').toLowerCase()
  const context = await walletTopUpContext(state, idUser)
  if (!context) {
    return { ok: false, message: serverT('api.needWallet'), payload: null }
  }

  if (method === 'mbway') {
    const amount = Number.parseFloat(String(payload.valor))
    const phoneDigits = String(payload.telemovel || '').replace(/\D/g, '')
    if (!Number.isFinite(amount) || amount <= 0 || phoneDigits.length < 9) {
      return { ok: false, message: serverT('api.incomplete'), payload: null }
    }
    if (context.minimumMBWayLoad != null && amount < context.minimumMBWayLoad) {
      return {
        ok: false,
        message: `${serverT('api.mbwayBelowMin')} (≥ ${context.minimumMBWayLoad}€)`,
        payload: null
      }
    }

    // Official UI (2024+) uses ThinkPay, not SET_WalletLoadMBWay:
    // POST /apis/payshopctt/Thinkpay/InitiatePayment?Amount&PhoneNumber=351#…&IdUserKey&EnumChargeType=3
    const localPhone = phoneDigits.startsWith('351') && phoneDigits.length >= 12
      ? phoneDigits.slice(3)
      : phoneDigits
    const idUserKey = await resolveIdUserKey(state, idUser)
    if (!idUserKey) {
      return { ok: false, message: serverT('api.incomplete'), payload: null }
    }

    const query = new URLSearchParams({
      Amount: String(amount),
      PhoneNumber: `351#${localPhone}`,
      IdUserKey: idUserKey,
      EnumChargeType: String(WalletPaymentMethod.MBWay)
    })
    const envelope = await schoolApiPost<SchoolEnvelope>(
      state.origin,
      `/apis/payshopctt/Thinkpay/InitiatePayment?${query.toString()}`,
      state.authToken,
      {},
      45000
    )
    const responseCode = Number(envelope.ResponseCode)
    console.info('[topup/mbway/thinkpay]', {
      amount,
      phone: `351#${localPhone}`,
      idUserKey,
      responseCode,
      responseMessage: envelope.ResponseMessage,
      responseObject: envelope.ResponseObject
    })

    if (responseCode !== SchoolResult.Success) {
      const school = schoolMessage(envelope.ResponseMessage)
      // Only fall back when the ThinkPay route itself is missing (older nodes).
      if (/404|not\s*found|cannot\s*get|não\s*encontr/i.test(school)) {
        return topUpWalletLegacyMbway(state, context, amount, localPhone)
      }
      return {
        ok: false,
        message: school && school !== 'Não foi possível concluir o pedido.' && school.toUpperCase() !== 'ERROR'
          ? school
          : serverT('api.mbwayProvider'),
        payload: envelope.ResponseObject
      }
    }

    return {
      ok: true,
      waiting: true,
      message: schoolMessage(envelope.ResponseMessage) || serverT('module.topUpSent'),
      payload: envelope.ResponseObject
    }
  }

  const email = String(payload.email || state.user.UserExtra?.Email || '').trim()
  if (!email) {
    return { ok: false, message: serverT('api.email'), payload: null }
  }

  const payshop = method === 'payshop'
  // Official webapp emails the existing Multibanco/Payshop reference (no amount field).
  const envelope = await schoolCall(state.serviceUrl, 'SET_SendEmailReference', {
    Email: email,
    CONF_CODE: payshop ? 'EMAIL_PAYSHOP_REFERENCE' : 'EMAIL_ATM_REFERENCE',
    Entity: payshop ? '' : (context.mbEntity || ''),
    Reference: payshop ? (context.payshopReference || '') : (context.mbReference || ''),
    IdUser: idUser,
    IdEnumPaymentMethod: payshop ? WalletPaymentMethod.Payshop : WalletPaymentMethod.Multibanco
  }, state.authToken)
  return {
    ok: envelope.ResponseCode === SchoolResult.Success,
    message: schoolMessage(envelope.ResponseMessage),
    payload: envelope.ResponseObject
  }
}

/** Official ThinkPay MB WAY needs the school IdUserKey (parent or child). */
async function resolveIdUserKey(state: PortalState, idUser: number) {
  const rows = await loadUserDirectory(state)
  return rows.find(row => row.idUser === idUser)?.key
    || rows.find(row => row.idUser === state.user.IdUser)?.key
    || state.user.IdUserKey
    || null
}

/** Older municipalities still expose SET_WalletLoadMBWay (WalletAccount.IdWallet). */
async function topUpWalletLegacyMbway(
  state: PortalState,
  context: {
    idWallet: WalletId
    idInstitution: number
  },
  amount: number,
  phone: string
) {
  const envelope = await schoolCall(state.serviceUrl, 'SET_WalletLoadMBWay', {
    IdWalletUser: context.idWallet,
    IdInstitution: context.idInstitution,
    IdEnumChannel: WalletPaymentMethod.MBWay,
    Amount: amount,
    Phone: phone
  }, state.authToken, 45000)
  const responseCode = Number(envelope.ResponseCode)
  const loadCode = walletLoadCode(envelope.ResponseObject)
  console.info('[topup/mbway/legacy]', {
    responseCode,
    loadCode,
    responseMessage: envelope.ResponseMessage,
    responseObject: envelope.ResponseObject
  })
  if (responseCode !== SchoolResult.Success) {
    const school = schoolMessage(envelope.ResponseMessage)
    return {
      ok: false,
      message: school && school !== 'Não foi possível concluir o pedido.'
        ? school
        : `${serverT('api.refused')} (rc=${responseCode})`,
      payload: envelope.ResponseObject
    }
  }
  const rejected = Number.isFinite(loadCode) && loadCode !== 0
  return {
    ok: !rejected,
    waiting: !rejected,
    message: rejected
      ? mbwayFailureMessage(loadCode, envelope.ResponseMessage)
      : schoolMessage(envelope.ResponseMessage) || serverT('module.topUpSent'),
    payload: envelope.ResponseObject
  }
}

async function walletTopUpContext(state: PortalState, idUser: number) {
  const [accountsEnvelope, walletUserEnvelope] = await Promise.all([
    walletGet(state, 'GET_WalletAccountCollection', idUser),
    walletGet(state, 'GET_UserWalletCreate', idUser)
  ])

  if (!schoolOk(accountsEnvelope) || !schoolOk(walletUserEnvelope)) return null

  const account = firstWalletAccount(accountsEnvelope.ResponseObject)
  const walletUser = walletUserEnvelope.ResponseObject && typeof walletUserEnvelope.ResponseObject === 'object'
    ? walletUserEnvelope.ResponseObject as Record<string, unknown>
    : null

  // Official: IdWalletUser param ← account.IdWallet; IdInstitution ← walletUser.IdWalletInstitution
  const idWallet = walletId(account?.IdWallet ?? account?.idWallet)
  const idInstitution = Number(
    walletUser?.IdWalletInstitution
    ?? walletUser?.idWalletInstitution
  ) || 0
  if (!idWallet || !idInstitution) {
    console.warn('[topup/context] missing ids', {
      hasAccount: Boolean(account),
      hasWalletUser: Boolean(walletUser),
      idWallet,
      idInstitution,
      accountKeys: account ? Object.keys(account).slice(0, 20) : [],
      walletUserKeys: walletUser ? Object.keys(walletUser).slice(0, 20) : []
    })
    return null
  }

  const minMBWay = Number(account?.MinimumMBWayLoad ?? account?.minimumMBWayLoad)
  return {
    idWallet,
    idInstitution,
    mbEntity: account?.MBEntity != null ? String(account.MBEntity) : '',
    mbReference: account?.MBReference != null ? String(account.MBReference) : '',
    payshopReference: account?.PayShopReference != null ? String(account.PayShopReference) : '',
    minimumMBWayLoad: Number.isFinite(minMBWay) && minMBWay > 0 ? minMBWay : null
  }
}

function mbwayFailureMessage(code: number, responseMessage?: string | null) {
  const mapped = Number.isFinite(code) ? mbwayLoadMessage(code) : serverT('module.topUpRejected')
  const school = cleanMessage(responseMessage)
  if (school && school !== mapped && school !== 'Não foi possível concluir o pedido.') {
    return Number.isFinite(code) ? `${mapped} (${school}) [${code}]` : `${mapped} (${school})`
  }
  return Number.isFinite(code) ? `${mapped} [${code}]` : mapped
}

function firstWalletAccount(payload: unknown): Record<string, unknown> | null {
  if (Array.isArray(payload)) {
    const first = payload.find(item => item && typeof item === 'object' && !Array.isArray(item))
    return first ? first as Record<string, unknown> : null
  }
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    // GET_WalletAccountCollection may return DTO_Wallet_MovementsCollection
    // { AccountCollection: [...] } or XML-style { AccountCollection: { DTO_Wallet_Account: [...] } }.
    for (const key of ['AccountCollection', 'Accounts', 'Items', 'List', 'DTO_Wallet_Account']) {
      const nested = firstWalletAccount(record[key])
      if (nested) return nested
    }
    if (record.IdWallet != null) return record
  }
  return null
}

function walletLoadCode(responseObject: unknown): number {
  const visit = (value: unknown, depth = 0): number => {
    if (value == null || depth > 4) return NaN
    if (typeof value === 'number') return value
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (/^-?\d+$/.test(trimmed)) return Number(trimmed)
      try {
        return visit(JSON.parse(trimmed), depth + 1)
      }
      catch {
        return NaN
      }
    }
    if (typeof value === 'object') {
      const record = value as Record<string, unknown>
      for (const key of Object.keys(record)) {
        if (key.toLowerCase() === 'walletloadcode') {
          const code = Number(record[key])
          if (Number.isFinite(code)) return code
        }
      }
      for (const nested of Object.values(record)) {
        const code = visit(nested, depth + 1)
        if (Number.isFinite(code)) return code
      }
    }
    return NaN
  }
  return visit(responseObject)
}

function mbwayLoadMessage(code: number) {
  switch (code) {
    case 1: return serverT('api.mbwayMonthLimit')
    case 2: return serverT('api.mbwayInvalidPhone')
    case 3: return serverT('api.mbwayMissing')
    case 4: return serverT('api.mbwayInactive')
    case 5: return serverT('api.mbwayProvider')
    case 6: return serverT('api.mbwayAboveMax')
    case 7: return serverT('api.mbwayBelowMin')
    default: return serverT('module.topUpRejected')
  }
}

/** Official SIGA refund enums (Payshop wallet). */
const WalletRefundType = { CloseAccount: 1, Refund: 2 } as const
const WalletRefundPaymentMode = { BankTransfer: 0, PostalOrder: 1 } as const
const MIN_REFUND_AMOUNT = 0.1
const MAX_REFUND_FILE_BYTES = 1048576
const REFUND_FILE_EXT = /\.(pdf|png|jpe?g)$/i

type RefundDeposit = {
  idWalletMovement: WalletId
  idWalletUser: WalletId
  amount: number
  amountCanBeRefund: number
  canBeRefund: boolean
  date: string | null
  description: string | null
  idRefundStatus: number
}

async function listRefundDeposits(state: PortalState, body: unknown) {
  const payload = (body && typeof body === 'object' ? body : {}) as { studentId?: string | null }
  const idUser = payload.studentId ? Number(payload.studentId) || state.user.IdUser || 0 : state.user.IdUser || 0
  if (!idUser) return { ok: false, message: serverT('api.incomplete'), payload: null }

  const [envelope, thresholdEnvelope] = await Promise.all([
    walletGet(state, 'GET_WalletDeposits', idUser),
    walletRefundThreshold(state).catch(() => null)
  ])
  if (!schoolOk(envelope)) {
    return {
      ok: false,
      message: schoolMessage(envelope.ResponseMessage) || serverT('refund.loadFailed'),
      payload: null
    }
  }

  const deposits = asRefundDeposits(envelope.ResponseObject)
  // Official: AmountThreshold = ResponseObject - 1; files required when amount >= threshold.
  const fileThreshold = thresholdEnvelope ?? null
  return {
    ok: true,
    message: schoolMessage(envelope.ResponseMessage),
    payload: {
      deposits,
      refundableCount: deposits.filter(item => item.canBeRefund && item.amountCanBeRefund > 0).length,
      fileThreshold
    }
  }
}

async function refundCosts(state: PortalState, body: unknown) {
  const payload = (body && typeof body === 'object' ? body : {}) as {
    studentId?: string | null
    amount?: number
  }
  const idUser = payload.studentId ? Number(payload.studentId) || state.user.IdUser || 0 : state.user.IdUser || 0
  const amount = Number(payload.amount)
  if (!idUser || !Number.isFinite(amount) || amount < MIN_REFUND_AMOUNT) {
    return { ok: false, message: serverT('api.incomplete'), payload: null }
  }

  const idWallet = await walletIdFor(state, idUser)
  if (!idWallet) return { ok: false, message: serverT('api.needWallet'), payload: null }
  // Official now keys refund costs by IdWallet (REST).
  const envelope = await schoolApiPost<SchoolEnvelope>(state.origin, `${WALLET_API}/GET_WalletRefundCosts`, state.authToken, {
    IdWallet: idWallet,
    CloseAccount: false,
    Amount: amount
  })
  if (!schoolOk(envelope) || !envelope.ResponseObject || typeof envelope.ResponseObject !== 'object') {
    return {
      ok: false,
      message: schoolMessage(envelope.ResponseMessage) || serverT('refund.costsFailed'),
      payload: null
    }
  }
  const row = envelope.ResponseObject as Record<string, unknown>
  return {
    ok: true,
    message: schoolMessage(envelope.ResponseMessage),
    payload: {
      amountTransfer: Number(row.AmountTransfer ?? row.amountTransfer) || 0,
      feeTransfer: Number(row.FeeTransfer ?? row.feeTransfer) || 0,
      amountValePostal: Number(row.AmountValePostal ?? row.amountValePostal) || 0,
      feeValePostal: Number(row.FeeValePostal ?? row.feeValePostal) || 0
    }
  }
}

async function requestWalletRefund(state: PortalState, body: unknown) {
  const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const idUser = payload.studentId ? Number(payload.studentId) || state.user.IdUser || 0 : state.user.IdUser || 0
  const idWalletMovement = walletId(payload.idWalletMovement)
  const idWalletUser = walletId(payload.idWalletUser)
  const amount = Number(payload.amount)
  const observations = String(payload.observations || '').trim()
  const acceptedTerms = payload.acceptedTerms === true
  const iban = normalizePt50Iban(payload.iban)
  const iban2 = normalizePt50Iban(payload.iban2)
  const ibanFile = asPayshopFile(payload.ibanFile)
  const ccFile = asPayshopFile(payload.ccFile)

  if (!idUser || !idWalletMovement || !Number.isFinite(amount) || amount < MIN_REFUND_AMOUNT) {
    return { ok: false, message: serverT('api.incomplete'), payload: null }
  }
  if (!acceptedTerms) {
    return { ok: false, message: serverT('refund.needTerms'), payload: null }
  }
  if (!observations) {
    return { ok: false, message: serverT('refund.needReason'), payload: null }
  }
  if (!isValidPt50Iban(iban) || iban !== iban2) {
    return { ok: false, message: serverT('refund.needIban'), payload: null }
  }

  // Official RequireFiles: close-account OR amount >= (GET_WalletRefundENUMType - 1).
  const fileThreshold = await walletRefundThreshold(state).catch(() => null)
  const filesRequired = fileThreshold == null || amount >= fileThreshold
  if (filesRequired && (!ibanFile || !ccFile)) {
    return { ok: false, message: serverT('refund.needFiles'), payload: null }
  }

  // Gate used by official UI before opening the refund form.
  const idWallet = idWalletUser || await walletIdFor(state, idUser)
  if (idWallet) {
    const gate = await schoolApiPost<SchoolEnvelope>(state.origin, `${WALLET_API}/GET_WalletRefundOrCloseAccount`, state.authToken, {
      IdUser: idUser,
      IdWalletUser: idWallet,
      IdRefundType: WalletRefundType.Refund
    })
    if (!schoolOk(gate)) {
      return {
        ok: false,
        message: schoolMessage(gate.ResponseMessage) || serverT('refund.notAllowed'),
        payload: null
      }
    }
  }

  const envelope = await schoolApiPost<SchoolEnvelope>(state.origin, `${WALLET_API}/SET_WalletRefundRequest`, state.authToken, {
    IdUser: idUser,
    IdWallet: idWallet || undefined,
    IdWalletMovement: idWalletMovement,
    Amount: amount,
    PaymentMode: WalletRefundPaymentMode.BankTransfer,
    IBAN: iban,
    IBAN2: iban2,
    Observations: observations,
    // Official toPayshopFile returns {} when no file was chosen.
    IBANFile: ibanFile || {},
    CCFile: ccFile || {}
  }, 60000)

  return {
    ok: envelope.ResponseCode === SchoolResult.Success,
    message: schoolMessage(envelope.ResponseMessage)
      || (envelope.ResponseCode === SchoolResult.Success ? serverT('refund.sent') : serverT('refund.rejected')),
    payload: envelope.ResponseObject
  }
}

/** Official: files required when amount >= (GET_WalletRefundENUMType - 1). */
async function walletRefundThreshold(state: PortalState) {
  const envelope = await schoolApiGet<SchoolEnvelope>(state.origin, `${WALLET_API}/GET_WalletRefundENUMType`, state.authToken)
  const raw = schoolOk(envelope) ? Number(envelope.ResponseObject) : NaN
  return Number.isFinite(raw) ? raw - 1 : null
}

async function walletIdFor(state: PortalState, idUser: number) {
  const accounts = await walletGet(state, 'GET_WalletAccountCollection', idUser).catch(() => null)
  const account = accounts && schoolOk(accounts) ? firstWalletAccount(accounts.ResponseObject) : null
  return walletId(account?.IdWallet ?? account?.idWallet)
}

/** Wallet ids are encrypted strings since the 2026 payshopctt API; older nodes used numbers. */
type WalletId = string | number

function walletId(value: unknown): WalletId {
  if (typeof value === 'string' && value.trim()) return /^\d+$/.test(value.trim()) ? Number(value) : value.trim()
  const num = Number(value)
  return Number.isFinite(num) && num > 0 ? num : ''
}

/** SET_PH_UsersPeriodsPicks PeriodDate: official sends dayjs(day).toISOString() (Lisbon midnight). */
function periodDateIso(value: string) {
  const raw = String(value || '').trim()
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/)
  const dashed = raw.match(/^(\d{2})-(\d{2})-(\d{4})/)
  const [y, m, d] = iso ? [iso[1], iso[2], iso[3]] : dashed ? [dashed[3], dashed[2], dashed[1]] : []
  if (!y) return ''
  const utcMidnight = Date.UTC(Number(y), Number(m) - 1, Number(d))
  const lisbon = new Date(new Date(utcMidnight).toLocaleString('en-US', { timeZone: 'Europe/Lisbon' }))
  const offsetMs = lisbon.getTime() - new Date(new Date(utcMidnight).toLocaleString('en-US', { timeZone: 'UTC' })).getTime()
  return new Date(utcMidnight - offsetMs).toISOString()
}

function asRefundDeposits(value: unknown): RefundDeposit[] {
  const rows = Array.isArray(value)
    ? value
    : value && typeof value === 'object' && Array.isArray((value as { Items?: unknown }).Items)
      ? (value as { Items: unknown[] }).Items
      : []
  const out: RefundDeposit[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const item = row as Record<string, unknown>
    const idWalletMovement = walletId(item.IdWalletMovement ?? item.idWalletMovement)
    if (!idWalletMovement) continue
    const amountCanBeRefund = Number(item.AmountCanBeRefund ?? item.amountCanBeRefund) || 0
    const canBeRefund = Boolean(item.CanBeRefund ?? item.canBeRefund) && amountCanBeRefund > 0
    out.push({
      idWalletMovement,
      idWalletUser: walletId(item.IdWalletUser ?? item.idWalletUser ?? item.IdWallet),
      amount: Number(item.Amount ?? item.amount) || 0,
      amountCanBeRefund,
      canBeRefund,
      date: item.Date != null ? String(item.Date) : item.date != null ? String(item.date) : null,
      description: item.Description != null ? String(item.Description) : item.description != null ? String(item.description) : null,
      idRefundStatus: Number(item.IdRefundStatus ?? item.idRefundStatus) || 0
    })
  }
  return out
}

/** Official bank-transfer form prefixes BBAN digits with PT50. */
function normalizePt50Iban(value: unknown) {
  const raw = String(value || '').replace(/\s+/g, '').toUpperCase()
  if (!raw) return ''
  if (/^PT\d{23}$/.test(raw)) return raw
  const digits = raw.replace(/\D/g, '')
  if (digits.length === 21) return `PT50${digits}`
  if (digits.length === 23 && digits.startsWith('50')) return `PT${digits}`
  if (digits.length === 25 && digits.startsWith('50')) return `PT${digits.slice(0, 23)}`
  return raw.startsWith('PT') ? raw : `PT50${digits}`
}

function isValidPt50Iban(iban: string) {
  if (!/^PT50\d{21}$/.test(iban)) return false
  const rearranged = `${iban.slice(4)}${iban.slice(0, 4)}`
  let expanded = ''
  for (const char of rearranged) {
    const code = char.charCodeAt(0)
    expanded += code >= 65 ? String(code - 55) : char
  }
  let remainder = 0
  for (const char of expanded) {
    remainder = (remainder * 10 + Number(char)) % 97
  }
  return remainder === 1
}

function asPayshopFile(value: unknown): { FileName: string, File: string } | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  const fileName = String(row.fileName || row.FileName || '').trim()
  let file = String(row.file || row.File || '').trim()
  if (file.includes(',')) file = file.split(',').pop() || ''
  if (!fileName || !file) return null
  if (!REFUND_FILE_EXT.test(fileName)) return null
  // Rough decoded size check (base64 → bytes).
  const bytes = Math.floor(file.length * 0.75)
  if (bytes <= 0 || bytes > MAX_REFUND_FILE_BYTES) return null
  return { FileName: fileName, File: file }
}

function emptyModule(message?: string): ModuleResult {
  return {
    ok: true,
    payload: null,
    message,
    source: null,
    canTopUp: false,
    canSaveDays: false,
    needRelogin: true
  }
}

function calendarPostError(envelope: unknown) {
  if (!envelope || typeof envelope !== 'object') return ''
  const record = envelope as Record<string, unknown>
  if (typeof record.title === 'string' && record.title.trim()) {
    const errors = record.errors && typeof record.errors === 'object'
      ? Object.values(record.errors as Record<string, unknown>)
        .flatMap(value => Array.isArray(value) ? value : [value])
        .filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
      : []
    return cleanMessage([record.title, ...errors].filter(Boolean).join(' — '))
  }
  if (typeof record.message === 'string' && record.message.trim()) return cleanMessage(record.message)
  if (typeof record.text === 'string' && record.text.trim()) return cleanMessage(record.text)
  return ''
}

function fineWindowStarted(fineStartDate: unknown, fineValue: unknown) {
  if (Number(fineValue) > 0 && (fineStartDate == null || fineStartDate === '')) return true
  const raw = String(fineStartDate || '').trim()
  if (!raw) return false
  const normalized = raw
    .replace(/^(\d{2})[-\/](\d{2})[-\/](\d{4})(.*)$/, '$3-$2-$1$4')
    .replace(' ', 'T')
  const stamp = Date.parse(normalized)
  return !Number.isNaN(stamp) && Date.now() > stamp
}

/** CalendarGeneric free days use -1 sentinels; never forward those IDs. */
function positiveId(value: unknown, fallback = 0) {
  const num = Number(value)
  return Number.isFinite(num) && num > 0 ? num : fallback
}

function nonNegId(value: unknown, fallback = 0) {
  const num = Number(value)
  return Number.isFinite(num) && num >= 0 ? num : fallback
}

/** Official booking POST dates are DD-MM-YYYY. */
function toPortalBookingDate(value: unknown) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return formatPortalDay(raw.slice(0, 10))
  const dashed = raw.match(/^(\d{2})-(\d{2})-(\d{4})/)
  if (dashed) return `${dashed[1]}-${dashed[2]}-${dashed[3]}`
  const slashed = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})/)
  if (slashed) return `${slashed[1]}-${slashed[2]}-${slashed[3]}`
  return ''
}

/** SIGA puts bare status codes ("SUCCESS", "ERROR"…) in ResponseMessage; never show those as text. */
function schoolMessage(raw?: string | null) {
  if (!raw || !String(raw).trim()) return ''
  const text = cleanMessage(raw)
  return /^(success|nodata|no data|error|accessdenied|access denied)$/i.test(text) ? '' : text
}

function firstMessage(...envelopes: Array<{ ResponseCode: number, ResponseMessage?: string | null }>) {
  for (const envelope of envelopes) {
    if (!schoolOk(envelope) && envelope.ResponseMessage) {
      return schoolMessage(envelope.ResponseMessage) || serverT('api.portalOpen')
    }
  }
  return undefined
}

