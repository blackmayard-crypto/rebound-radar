import { DurableObject } from 'cloudflare:workers';
import { derivePasswordResponse } from './passwords.mjs';

export { default } from './worker.mjs';

export class MembershipPasswordHasher extends DurableObject {
  fetch(request) {
    return derivePasswordResponse(request);
  }
}
