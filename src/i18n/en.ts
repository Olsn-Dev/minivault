// English strings. This is the reference dictionary: every key must also exist in sv.ts.
// Placeholders are written as {name}.
export const en = {
  // ----- App shell -----
  'app.name': 'MiniVault',
  'app.starting': 'Starting…',
  'app.error': 'Error: {message}',
  'app.version': 'Version',
  'app.bundledGit': 'Bundled Git',
  'app.bundledLfs': 'Bundled Git LFS',
  'settings.language': 'Language',

  // ----- File states -----
  'state.available': 'Available',
  'state.lockedByMe': 'Checked out by me',
  'state.lockedByOther': 'Checked out by {owner}',

  // ----- Vault errors -----
  'err.folderNotEmpty': 'The folder {dir} is not empty.',
  'err.notAVault': '{dir} is not a MiniVault folder.',
  'err.commentRequired': 'A comment is required when checking in.',
  'err.pendingUploadExists': 'A previous check-in is waiting to be uploaded. Upload it first.',
  'err.lockedByOther': '{path} is checked out by {owner}, not by you.',
  'err.notCheckedOutByYou': '{path} is not checked out by you.',
  'err.lockedBy': 'Checked out by {owner}.',
  'err.fileTypeNotLockable': 'This file type cannot be checked out.',
  'err.checkoutFailed': 'Could not check out: {details}',
  'err.cannotCombine': 'Could not combine your pending check-ins with the server version: {details}',
  'err.serverUnreachable': 'Could not reach the server to read lock status: {details}',
  'err.locksHttp': 'Could not read lock status (HTTP {status}).',
  'err.waitingForUpload': 'Waiting for upload: {paths}',
  'err.cannotUnlock': 'Could not release the lock on {path}: {details}',
  'err.notCheckedOut': '{path} is not checked out.',
  'err.targetOutsideVault': 'The target folder is outside the vault.',
  'err.fileExists': '{path} already exists.',
  'err.checkOutFirst': 'Check out the file first.',
  'err.notCheckedIn': '{path} has not been checked in.',
  'err.uncommittedChanges': '{path} has changes that are not checked in.',
  'err.newerOnServer': 'There is a newer version of {path}. Get latest first.',
  'err.notOnServer': '{path} does not exist on the server.',
  'err.alreadyReleased': 'This version of {path} is already released as {revision}.',
  'err.releaseFailed': 'Could not release revision: {details}',
  'err.foldersHaveChanges': 'These files have local changes and would disappear: {paths}',
  'err.uploadFailed': 'Upload failed: {details}',
  'err.uploadFailedRetries': 'Upload failed after several attempts.',
  'err.conflictWithServer': 'Conflict with the server version: {details}',
  'err.uploadedButUnlockFailed': 'Uploaded, but could not release the lock: {details}',
} as const;
