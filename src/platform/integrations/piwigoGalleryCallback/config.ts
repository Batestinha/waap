import type { AppConfig } from '../../config/runtimeConfig';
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

export function piwigoGalleryCallbackOidcConfigFromAppConfig(
  config: Pick<
    AppConfig,
    | 'TOPOMARE_OIDC_ISSUER'
    | 'TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE'
    | 'TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID'
  >
): PiwigoGalleryCallbackOidcConfig | undefined {
  const audience = config.TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE ?? '';
  const clientId = config.TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID ?? '';
  if (audience === '' && clientId === '') {
    return undefined;
  }
  if (audience === '' || clientId === '' || config.TOPOMARE_OIDC_ISSUER === '') {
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
    issuer: parseCanonicalHttpsIssuer(config.TOPOMARE_OIDC_ISSUER),
    audience,
    clientId
  };
}
