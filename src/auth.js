// Accounts. This open-source build keeps accounts on each Mac (email and
// password, hashed with scrypt). There is no guest mode. Sign-in with Google,
// Discord, GitHub and the Admin page in the full Umbra run on an account server
// that is not part of this repository, so they are disabled here.
const impl = require('./auth-local');
const notInBuild = () => { throw new Error('This feature isn’t part of the open-source build'); };

module.exports = {
  configured: () => false,
  init: impl.init,
  state: () => ({ ...impl.state(), mode: 'local' }),
  locked: impl.locked,
  signInEmail: impl.signInEmail,
  signUpEmail: impl.signUpEmail,
  signOut: impl.signOut,
  handleUrl: () => {},
  retry: async () => {},
  signInProvider: notInBuild,
  cancelPending: () => {},
  resetPassword: notInBuild,
  setPassword: notInBuild,
  adminList: notInBuild,
  adminHwidBan: notInBuild,
  adminUserBan: notInBuild,
};
