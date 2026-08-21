import { parseCanonicalHttpsIssuer } from '../../identity/clientCredentialsTokenProvider';

export const TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE_ENV =
  'TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE';
export const TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID_ENV =
  'TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID';
export const TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE = 'wabp-gallery-callback';
export const TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID =
  'topomare-piwigo-gallery-callback';

export interface PiwigoGalleryCallbackOidcConfig {
  issuer: string;
  audience: typeof TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE;
  clientId: typeof TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID;
}

interface PiwigoGalleryCallbackConfigInput {
  TOPOMARE_OIDC_ISSUER?: string | undefined;
  TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE?: string | undefined;
  TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID?: string | undefined;
}

export function piwigoGalleryCallbackOidcConfigFromAppConfig(
  config: object
): PiwigoGalleryCallbackOidcConfig | undefined {
  const input = config as PiwigoGalleryCallbackConfigInput;
  const audience = input.TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE ?? '';
  const clientId = input.TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID ?? '';
  const issuer = input.TOPOMARE_OIDC_ISSUER ?? '';
  if (audience === '' && clientId === '') {
    return undefined;
  }
  if (audience === '' || clientId === '' || issuer === '') {
    throw new Error('Topomare Piwigo Gallery callback OIDC configuration is incomplete.');
  }
  if (audience !== TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE) {
    throw new Error(
      `${TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE_ENV} must be ${TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE}.`
    );
  }
  if (clientId !== TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID) {
    throw new Error(
      `${TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID_ENV} must be ${TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID}.`
    );
  }
  return {
    issuer: parseCanonicalHttpsIssuer(issuer),
    audience,
    clientId
  };
}
