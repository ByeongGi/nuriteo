use super::super::*;
use super::challenge_replay::{local_user, seed_users};
use super::database::{database_time, fixture_pool, keyring, reset_fixture};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;

use crate::config::InstanceSettingBootstrap;
use crate::database::{MigrationOptions, run_embedded_migrations};
use crate::identity::{BrowserMethod, BrowserRequestHeaders};
use crate::instance_settings::InstanceSettingsRepository;
use crate::mfa::MfaHttpService;

#[tokio::test]
#[ignore = "requires tests/fixtures/postgres-mfa-challenge/run.sh"]
pub(crate) async fn actual_second_factor_gates_a_password_login_until_the_code_is_entered() {
    let pool = fixture_pool().await;
    reset_fixture(&pool).await;
    run_embedded_migrations(
        &pool,
        MigrationOptions::new(Duration::from_secs(5), Duration::from_secs(30)).unwrap(),
    )
    .await
    .unwrap();
    InstanceSettingsRepository::new(pool.clone(), Duration::from_secs(5))
        .unwrap()
        .materialize(&InstanceSettingBootstrap::empty())
        .await
        .unwrap();
    seed_users(&pool).await;
    let session_policy = SessionPolicy::default();
    let sessions = SessionService::new(pool.clone(), session_policy);
    let service = MfaService::new(
        pool.clone(),
        keyring([71; 32]),
        session_policy,
        MfaChallengePolicy::default(),
    );
    let http = MfaHttpService::production(
        pool.clone(),
        &url::Url::parse("http://127.0.0.1:3000").unwrap(),
        keyring([71; 32]),
        session_policy,
    )
    .unwrap();

    let enrolling = password_login(&pool, &sessions).await;
    assert!(
        !status_restricted(&http, enrolling.token()).await,
        "an account without MFA is not restricted after a password login"
    );
    let enrollment = service
        .begin_enrollment(enrolling.token(), "second-factor:begin")
        .await
        .unwrap();
    let now = database_time(&pool).await;
    let counter = u64::try_from(now.unix_timestamp() / TOTP_STEP_SECONDS).unwrap();
    let code_at =
        |step: u64| TotpCode::parse(&hotp(enrollment.secret.expose(), step).unwrap()).unwrap();
    let completed = service
        .confirm_enrollment(
            enrolling.token(),
            enrollment.metadata.id,
            &code_at(counter - 1),
            "second-factor:confirm",
        )
        .await
        .unwrap();
    let enrolled = completed.session;
    assert!(
        !status_restricted(&http, enrolled.token()).await,
        "confirming enrollment proves the second factor for that Session"
    );

    let password_only = password_login(&pool, &sessions).await;
    assert!(
        status_restricted(&http, password_only.token()).await,
        "a password login of an enrolled account is restricted until the code is entered"
    );
    assert_eq!(
        service
            .begin_enrollment(password_only.token(), "second-factor:replace")
            .await
            .unwrap_err(),
        MfaServiceError::Unauthorized,
        "the password alone cannot enroll a different authenticator"
    );
    assert_eq!(
        service
            .disable_self(password_only.token(), "second-factor:disable")
            .await
            .unwrap_err(),
        MfaServiceError::Unauthorized,
        "the password alone cannot turn MFA off"
    );

    let verified = service
        .verify_totp(
            password_only.token(),
            &code_at(counter),
            "second-factor:challenge",
        )
        .await
        .unwrap();
    assert!(
        !status_restricted(&http, verified.token()).await,
        "entering the code lifts the restriction for the rotated Session"
    );
    assert!(
        !status_restricted(&http, enrolled.token()).await,
        "another Session that already proved the second factor stays verified"
    );

    let recovering = password_login(&pool, &sessions).await;
    assert!(status_restricted(&http, recovering.token()).await);
    let recovery_code = RecoveryCode::new(completed.recovery_codes[0].expose().to_vec()).unwrap();
    let recovered = service
        .recover(recovering.token(), recovery_code, "second-factor:recover")
        .await
        .unwrap();
    assert!(
        !status_restricted(&http, recovered.token()).await,
        "a recovery code also satisfies the second factor"
    );

    reset_fixture(&pool).await;
    pool.close(Duration::from_secs(2)).await.unwrap();
}

async fn password_login(pool: &DatabasePool, sessions: &SessionService) -> IssuedSession {
    let mut connection = pool.acquire().await.unwrap();
    let mut transaction = connection.begin().await.unwrap();
    let issued = sessions
        .issue_in_transaction(&mut transaction, local_user())
        .await
        .unwrap();
    transaction.commit().await.unwrap();
    issued
}

async fn status_restricted(http: &MfaHttpService, token: &SessionToken) -> bool {
    let csrf = format!("nrt_csrf_{}", URL_SAFE_NO_PAD.encode([1_u8; 32]));
    let cookie = format!(
        "nuriteo_dev_session={}; nuriteo_dev_csrf={csrf}",
        token.expose()
    );
    let cookies = [cookie.as_str()];
    http.status(BrowserRequestHeaders {
        method: BrowserMethod::Get,
        origins: &[],
        cookie_headers: &cookies,
        csrf_headers: &[],
    })
    .await
    .unwrap()
    .restricted
}
