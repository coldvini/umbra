// This source build has no accounts: Umbra opens without signing in. Sign-in in the
// released app runs on an account server that is not part of this repository.
const user = { id: 'local', name: 'You', email: '', provider: 'local' };
const notInBuild = () => { throw new Error('Accounts aren’t part of the source build'); };

module.exports = {
  configured: () => false,
  init: async () => {},
  state: () => ({ required: false, ready: true, user, hasAccounts: false, role: 'user', banned: null, providers: [], mode: 'local' }),
  locked: () => false,
  handleUrl: () => {},
  retry: async () => {},
  cancelPending: () => {},
  signOut: async () => {},
  signInEmail: notInBuild,
  signUpEmail: notInBuild,
  signInProvider: notInBuild,
  resetPassword: notInBuild,
  setPassword: notInBuild,
  adminList: notInBuild,
  adminHwidBan: notInBuild,
  adminUserBan: notInBuild,
};
