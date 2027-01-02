/** The code of what a person has to confirm with a passkey first. */
export const PASSKEY_CHECK_NEEDED = "PASSKEY_CHECK_NEEDED"
/** The code of a refused passkey that belongs to another account than the one signed in. */
export const PASSKEY_OF_ANOTHER_ACCOUNT = "PASSKEY_OF_ANOTHER_ACCOUNT"
export const ofAnotherAccount = (error: { code?: string; message?: string }) => error.code === PASSKEY_OF_ANOTHER_ACCOUNT
