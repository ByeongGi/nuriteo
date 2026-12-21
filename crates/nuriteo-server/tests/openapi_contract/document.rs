#![allow(unused_imports)]
use super::routes::*;
use super::*;
use axum::Router;

use axum::body::{Body, to_bytes};

use axum::http::{Request, StatusCode, header::CONTENT_TYPE};

use axum::response::Response;

use nuriteo_server::app::build_router;

use nuriteo_server::openapi::{self, DOCS_PATH, DOCUMENT_PATH};

use serde_json::{Value, json};

use super::{REQUEST_ID, SNAPSHOT};
use tower::ServiceExt;

#[test]
pub(crate) fn versioned_document_matches_the_reviewed_snapshot() {
    let document = serde_json::to_string_pretty(&openapi::document()).unwrap();
    let document = format!("{document}\n");
    if std::env::var_os("NURITEO_UPDATE_OPENAPI_SNAPSHOT").is_some() {
        let path =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/openapi-v1.json");
        std::fs::write(path, &document).unwrap();
        return;
    }
    assert_eq!(document, SNAPSHOT);
}

#[test]
pub(crate) fn published_content_is_binary_and_cookie_free() {
    let document = serde_json::to_value(openapi::document()).unwrap();
    for path in [
        "/api/v1/published-examples/{public_id}/content",
        "/api/v1/published-examples/{public_id}/versions/{version_number}/content",
    ] {
        let operation = &document["paths"][path]["get"];
        assert!(operation.get("security").is_none());
        assert_eq!(
            operation["responses"]["200"]["content"]["application/vnd.nuriteo.published-project-bundle"]
                ["schema"]["format"],
            "binary"
        );
        for status in ["404", "416", "422", "500", "503", "504"] {
            assert_eq!(
                operation["responses"][status]["content"]["application/problem+json"]["schema"]["$ref"],
                "#/components/schemas/ProblemDetails"
            );
        }
    }
}

#[test]
pub(crate) fn audit_api_declares_cursor_export_and_retention_security_boundaries() {
    let document = serde_json::to_value(openapi::document()).unwrap();
    let list = &document["paths"]["/api/v1/admin/audit-events"]["get"];
    let parameters = list["parameters"].as_array().unwrap();
    for name in [
        "from",
        "to",
        "actorType",
        "actorId",
        "actionCode",
        "result",
        "scopeType",
        "scopeId",
        "targetType",
        "targetId",
        "cursor",
        "limit",
    ] {
        assert!(parameters.iter().any(|parameter| parameter["name"] == name));
    }
    assert_eq!(
        list["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/AdminAuditEventCollectionView"
    );
    for path in [
        "/api/v1/admin/audit-events/export",
        "/api/v1/admin/audit-retention/prune",
    ] {
        let operation = &document["paths"][path]["post"];
        let headers = operation["parameters"]
            .as_array()
            .unwrap()
            .iter()
            .map(|parameter| parameter["name"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert!(headers.contains(&"Origin"));
        assert!(headers.contains(&"X-CSRF-Token"));
        assert_eq!(operation["security"][0]["projectSessionCookie"], json!([]));
    }
    assert_eq!(
        document["components"]["schemas"]["AdminAuditExportFormat"]["enum"],
        json!(["jsonl", "csv"])
    );
    let export_response =
        &document["paths"]["/api/v1/admin/audit-events/export"]["post"]["responses"]["200"];
    assert!(
        export_response["content"]
            .get("application/x-ndjson")
            .is_some()
    );
    assert!(export_response["content"].get("text/csv").is_some());
    assert!(
        export_response["content"]
            .get("application/octet-stream")
            .is_none()
    );
    assert!(
        export_response["headers"]
            .get("Content-Disposition")
            .is_some()
    );
    assert!(
        export_response["headers"]
            .get("X-Nuriteo-Next-Cursor")
            .is_some()
    );
}

#[test]
pub(crate) fn backup_api_declares_admin_mutation_and_concurrency_boundaries() {
    let document = serde_json::to_value(openapi::document()).unwrap();
    let console = &document["paths"]["/api/v1/admin/backups"]["get"];
    assert_eq!(console["security"][0]["projectSessionCookie"], json!([]));
    assert_eq!(
        console["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/AdminBackupConsoleView"
    );
    assert!(console["responses"]["200"]["headers"].get("ETag").is_some());

    for (path, method, required_headers) in [
        (
            "/api/v1/admin/backups/policy",
            "put",
            &["If-Match", "Origin", "X-CSRF-Token"][..],
        ),
        (
            "/api/v1/admin/backups/operations",
            "post",
            &["Origin", "X-CSRF-Token"][..],
        ),
    ] {
        let operation = &document["paths"][path][method];
        let headers = operation["parameters"]
            .as_array()
            .unwrap()
            .iter()
            .map(|parameter| parameter["name"].as_str().unwrap())
            .collect::<Vec<_>>();
        for required in required_headers {
            assert!(headers.contains(required));
        }
        assert_eq!(operation["security"][0]["projectSessionCookie"], json!([]));
    }

    let operation_request = &document["components"]["schemas"]["AdminBackupOperationRequest"];
    assert_eq!(operation_request["additionalProperties"], false);
    assert_eq!(
        sorted_keys(&operation_request["properties"]),
        vec!["backupId", "kind"]
    );
}

#[test]
pub(crate) fn integration_ca_api_exposes_only_server_bound_safe_metadata() {
    let document = serde_json::to_value(openapi::document()).unwrap();
    let stage = &document["paths"]["/api/v1/admin/integrations/{integrationType}/{integrationId}/ca/candidates"]
        ["post"];
    let headers = stage["parameters"]
        .as_array()
        .unwrap()
        .iter()
        .map(|parameter| parameter["name"].as_str().unwrap())
        .collect::<Vec<_>>();
    for required in ["if-match", "idempotency-key", "x-csrf-token", "origin"] {
        assert!(headers.contains(&required));
    }
    assert_eq!(stage["security"][0]["projectSessionCookie"], json!([]));

    let request = &document["components"]["schemas"]["StageRequest"];
    assert_eq!(sorted_keys(&request["properties"]), vec!["pem"]);
    assert_eq!(request["additionalProperties"], false);
    assert_eq!(request["properties"]["pem"]["maxLength"], 1_048_576);

    let view = &document["components"]["schemas"]["IntegrationCaView"];
    assert_eq!(
        sorted_keys(&view["properties"]),
        vec![
            "earliestExpiry",
            "fingerprints",
            "id",
            "integrationId",
            "integrationType",
            "state",
            "version",
        ]
    );
    for forbidden in ["pem", "secret", "host", "port", "endpoint"] {
        assert!(view["properties"].get(forbidden).is_none());
    }
}

#[test]
pub(crate) fn operations_dashboard_is_admin_only_and_uses_safe_aggregate_schema() {
    let document = serde_json::to_value(openapi::document()).unwrap();
    let operation = &document["paths"]["/api/v1/admin/operations"]["get"];
    assert_eq!(operation["security"][0]["projectSessionCookie"], json!([]));
    assert_eq!(
        operation["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/AdminOperationsView"
    );
    let usage = &document["components"]["schemas"]["AdminUsageView"]["properties"];
    for name in [
        "activeUsers",
        "activeOrganizations",
        "activeProjects",
        "verifiedBundles",
        "trackedPhysicalBytes",
        "reservedBytes",
    ] {
        assert!(usage.get(name).is_some());
    }
    for forbidden in ["objectKey", "endpoint", "credential", "error", "sql"] {
        assert!(usage.get(forbidden).is_none());
    }
}

#[test]
pub(crate) fn support_bundle_is_admin_only_and_has_no_secret_bearing_fields() {
    let document = serde_json::to_value(openapi::document()).unwrap();
    let operation = &document["paths"]["/api/v1/admin/support-bundle"]["get"];
    assert_eq!(operation["security"][0]["projectSessionCookie"], json!([]));
    assert_eq!(
        operation["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/AdminSupportBundleView"
    );
    let bundle = &document["components"]["schemas"]["AdminSupportBundleView"]["properties"];
    for required in [
        "schemaVersion",
        "format",
        "generatedAt",
        "release",
        "configuration",
        "operations",
        "integrations",
        "diagnostics",
        "exclusions",
    ] {
        assert!(bundle.get(required).is_some());
    }
    for forbidden in [
        "environment",
        "cookie",
        "token",
        "authorization",
        "source",
        "payload",
        "rows",
    ] {
        assert!(bundle.get(forbidden).is_none());
    }
}

#[tokio::test]
pub(crate) async fn serves_the_versioned_document_from_the_application_router() {
    let response = get(build_router(), DOCUMENT_PATH).await;

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[CONTENT_TYPE], "application/json");
    let document = json_body(response).await;
    assert_eq!(document["openapi"], "3.1.0");
    assert_eq!(document["info"]["version"], "1.0.0");
    assert_eq!(
        document["paths"]
            .as_object()
            .unwrap()
            .keys()
            .collect::<Vec<_>>(),
        vec![
            "/api/v1/access-tokens",
            "/api/v1/access-tokens/{tokenId}",
            "/api/v1/access-tokens/{tokenId}/rotate",
            "/api/v1/admin/activation-invitations",
            "/api/v1/admin/activation-invitations/{invitation_id}",
            "/api/v1/admin/activation-invitations/{invitation_id}/reissue",
            "/api/v1/admin/ai-settings",
            "/api/v1/admin/audit-events",
            "/api/v1/admin/audit-events/export",
            "/api/v1/admin/audit-events/{eventId}",
            "/api/v1/admin/audit-retention/preview",
            "/api/v1/admin/audit-retention/prune",
            "/api/v1/admin/backups",
            "/api/v1/admin/backups/operations",
            "/api/v1/admin/backups/policy",
            "/api/v1/admin/email-deliveries",
            "/api/v1/admin/email-deliveries/{deliveryId}/cancel",
            "/api/v1/admin/email-deliveries/{deliveryId}/retry",
            "/api/v1/admin/git-providers",
            "/api/v1/admin/git-providers/{provider_id}",
            "/api/v1/admin/git-providers/{provider_id}/activate",
            "/api/v1/admin/git-providers/{provider_id}/disable",
            "/api/v1/admin/integrations/{integrationType}/{integrationId}/ca",
            "/api/v1/admin/integrations/{integrationType}/{integrationId}/ca/candidates",
            "/api/v1/admin/integrations/{integrationType}/{integrationId}/ca/candidates/{candidateId}/activate",
            "/api/v1/admin/maintenance",
            "/api/v1/admin/mfa-policy",
            "/api/v1/admin/mfa-policy/preview",
            "/api/v1/admin/mfa-reset-targets",
            "/api/v1/admin/oidc/providers",
            "/api/v1/admin/oidc/providers/{providerId}",
            "/api/v1/admin/oidc/providers/{providerId}/activate",
            "/api/v1/admin/oidc/providers/{providerId}/disable",
            "/api/v1/admin/oidc/providers/{providerId}/rotate-secret",
            "/api/v1/admin/operations",
            "/api/v1/admin/policy-cleanup/preview",
            "/api/v1/admin/registries",
            "/api/v1/admin/registries/{registryId}",
            "/api/v1/admin/registries/{registryId}/activate",
            "/api/v1/admin/registries/{registryId}/default",
            "/api/v1/admin/registries/{registryId}/disable",
            "/api/v1/admin/registries/{registryId}/rotate-token",
            "/api/v1/admin/registry-scopes",
            "/api/v1/admin/settings",
            "/api/v1/admin/settings/{key}",
            "/api/v1/admin/settings/{key}/impact",
            "/api/v1/admin/status",
            "/api/v1/admin/support-bundle",
            "/api/v1/admin/updates/approval",
            "/api/v1/admin/updates/history",
            "/api/v1/admin/updates/readiness",
            "/api/v1/admin/users/{userId}/mfa/reset",
            "/api/v1/ai/status",
            "/api/v1/auth/activation",
            "/api/v1/auth/oidc/providers",
            "/api/v1/auth/oidc/{providerId}/begin",
            "/api/v1/auth/oidc/{providerId}/callback",
            "/api/v1/auth/session",
            "/api/v1/auth/sessions",
            "/api/v1/git/repository-imports",
            "/api/v1/me",
            "/api/v1/me/deploy-credentials",
            "/api/v1/me/deploy-credentials/{provider}",
            "/api/v1/me/git-connections",
            "/api/v1/me/git-connections/{connection_id}",
            "/api/v1/me/git-connections/{connection_id}/rotate",
            "/api/v1/me/git-providers",
            "/api/v1/me/oidc-identities",
            "/api/v1/me/oidc-identities/{providerId}",
            "/api/v1/me/organization-invitations/accept",
            "/api/v1/me/organization-invitations/decline",
            "/api/v1/me/workspaces",
            "/api/v1/mfa",
            "/api/v1/mfa/challenge",
            "/api/v1/mfa/enrollment",
            "/api/v1/mfa/enrollment/confirm",
            "/api/v1/mfa/recovery",
            "/api/v1/notification-preferences",
            "/api/v1/notifications",
            "/api/v1/notifications/{notificationId}",
            "/api/v1/organizations",
            "/api/v1/organizations/{organization_id}",
            "/api/v1/organizations/{organization_id}/archive",
            "/api/v1/organizations/{organization_id}/invitations",
            "/api/v1/organizations/{organization_id}/invitations/{invitation_id}",
            "/api/v1/organizations/{organization_id}/invitations/{invitation_id}/reissue",
            "/api/v1/organizations/{organization_id}/members",
            "/api/v1/organizations/{organization_id}/members/{user_id}",
            "/api/v1/organizations/{organization_id}/teams",
            "/api/v1/organizations/{organization_id}/teams/{team_id}",
            "/api/v1/organizations/{organization_id}/teams/{team_id}/members",
            "/api/v1/organizations/{organization_id}/teams/{team_id}/members/{user_id}",
            "/api/v1/organizations/{organization_id}/teams/{team_id}/project-roles",
            "/api/v1/organizations/{organization_id}/teams/{team_id}/project-roles/{project_id}",
            "/api/v1/project-share-links/{token}",
            "/api/v1/project-share-links/{token}/content",
            "/api/v1/project-share-links/{token}/duplicates",
            "/api/v1/projects/{projectId}/access-tokens",
            "/api/v1/projects/{projectId}/access-tokens/{tokenId}",
            "/api/v1/projects/{projectId}/access-tokens/{tokenId}/rotate",
            "/api/v1/projects/{project_id}/changes",
            "/api/v1/projects/{project_id}/changes/file",
            "/api/v1/projects/{project_id}/changes/revert",
            "/api/v1/projects/{project_id}/git",
            "/api/v1/projects/{project_id}/git/branches",
            "/api/v1/projects/{project_id}/git/commit-push",
            "/api/v1/projects/{project_id}/git/import",
            "/api/v1/projects/{project_id}/git/pull",
            "/api/v1/projects/{project_id}/git/pull-requests",
            "/api/v1/projects/{project_id}/git/switch",
            "/api/v1/projects/{project_id}/history/compare",
            "/api/v1/projects/{project_id}/history/compare/file",
            "/api/v1/published-examples",
            "/api/v1/published-examples/{public_id}",
            "/api/v1/published-examples/{public_id}/content",
            "/api/v1/published-examples/{public_id}/forks",
            "/api/v1/published-examples/{public_id}/versions/{version_number}",
            "/api/v1/published-examples/{public_id}/versions/{version_number}/content",
            "/api/v1/published-examples/{public_id}/versions/{version_number}/forks",
            "/api/v1/setup/status",
            "/api/v1/site-files/{label}",
            "/api/v1/version",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/ai/chat",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/ai/completions",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/archive",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/content",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/content/{bundle_id}",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/deployments",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/deployments/{deployment_id}",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/deployments/{deployment_id}/files/{sha256}",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/deployments/{deployment_id}/finalize",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/deployments/{deployment_id}/promote",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/duplicates",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/environment",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/environment/import",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/environment/variables",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/environment/variables/{name}",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/history/restore",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/origin",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/published-examples",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/published-examples/{example_id}",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/published-examples/{example_id}/active-version",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/published-examples/{example_id}/republish",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/published-examples/{example_id}/unpublish",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/published-examples/{example_id}/versions",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/recovery-checkpoints",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/restore",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/roles",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/roles/{user_id}",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/runtime-environment",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/save-sessions",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/save-sessions/{session_id}",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/save-sessions/{session_id}/complete",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/save-sessions/{session_id}/parts",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/save-sessions/{session_id}/parts/receipts",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/save-sessions/{session_id}/reconcile",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/save-sessions/{session_id}/upload",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/save-sessions/{session_id}/upload/parts/{part_number}",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/share-links",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/share-links/{link_id}",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/site",
            "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/versions",
        ]
    );
    assert_eq!(
        document["paths"]["/api/v1/me/workspaces"]["get"]["responses"]["200"]["content"]["application/json"]
            ["schema"]["$ref"],
        "#/components/schemas/WorkspaceCollectionView"
    );
    let setup = &document["paths"]["/api/v1/setup/status"]["get"];
    assert!(setup.get("security").is_none());
    assert_eq!(
        setup["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/SetupStatus"
    );
    assert_eq!(
        setup["responses"]["200"]["headers"]["cache-control"]["description"],
        "Always no-store"
    );
    assert_eq!(
        document["components"]["schemas"]["SetupStatus"]["required"],
        json!(["bootstrapRequired"])
    );
    assert_eq!(
        document["components"]["schemas"]["SetupStatus"]["properties"]
            .as_object()
            .expect("setup properties must be an object")
            .keys()
            .collect::<Vec<_>>(),
        vec!["bootstrapRequired"]
    );
}

#[test]
pub(crate) fn git_api_exposes_only_metadata_and_requires_browser_mutation_guards() {
    let document = serde_json::to_value(openapi::document()).unwrap();
    let schemas = document["components"]["schemas"].as_object().unwrap();
    for schema in [
        "GitConnectionView",
        "GitRemoteView",
        "GitOperationView",
        "GitRepositoryOpenView",
        "GitBranchListView",
        "GitPullRequestView",
    ] {
        let serialized = serde_json::to_string(&schemas[schema]).unwrap();
        assert!(!serialized.contains("token"));
        assert!(!serialized.contains("credentialPlaintext"));
    }
    for path in [
        "/api/v1/me/git-connections",
        "/api/v1/me/git-connections/{connection_id}/rotate",
        "/api/v1/projects/{project_id}/git/import",
        "/api/v1/projects/{project_id}/git/pull",
        "/api/v1/projects/{project_id}/git/commit-push",
        "/api/v1/git/repository-imports",
        "/api/v1/projects/{project_id}/git/branches",
        "/api/v1/projects/{project_id}/git/switch",
        "/api/v1/projects/{project_id}/git/pull-requests",
        "/api/v1/projects/{project_id}/changes/revert",
    ] {
        let operation = &document["paths"][path]["post"];
        let parameters = operation["parameters"].as_array().unwrap();
        assert!(
            parameters
                .iter()
                .any(|parameter| parameter["name"] == "Origin")
        );
        assert!(
            parameters
                .iter()
                .any(|parameter| parameter["name"] == "X-CSRF-Token")
        );
        assert_eq!(operation["security"][0]["projectSessionCookie"], json!([]));
    }
    for path in [
        "/api/v1/projects/{project_id}/git/pull",
        "/api/v1/projects/{project_id}/git/commit-push",
        "/api/v1/projects/{project_id}/git/branches",
        "/api/v1/projects/{project_id}/git/switch",
        "/api/v1/projects/{project_id}/changes/revert",
    ] {
        let parameters = document["paths"][path]["post"]["parameters"]
            .as_array()
            .unwrap();
        assert!(
            parameters
                .iter()
                .any(|parameter| parameter["name"] == "If-Match")
        );
    }
}

#[test]
pub(crate) fn git_provider_administration_is_guarded_versioned_and_secret_free() {
    let document = serde_json::to_value(openapi::document()).unwrap();
    let schema =
        serde_json::to_string(&document["components"]["schemas"]["GitProviderAdminView"]).unwrap();
    for forbidden in ["token", "clientSecret", "credential", "caPem", "privateKey"] {
        assert!(!schema.contains(forbidden));
    }
    for (path, method, needs_etag) in [
        ("/api/v1/admin/git-providers", "post", false),
        ("/api/v1/admin/git-providers/{provider_id}", "patch", true),
        ("/api/v1/admin/git-providers/{provider_id}", "delete", true),
        (
            "/api/v1/admin/git-providers/{provider_id}/activate",
            "post",
            true,
        ),
        (
            "/api/v1/admin/git-providers/{provider_id}/disable",
            "post",
            true,
        ),
    ] {
        let operation = &document["paths"][path][method];
        assert_eq!(operation["security"][0]["projectSessionCookie"], json!([]));
        let parameters = operation["parameters"].as_array().unwrap();
        for header in ["Origin", "X-CSRF-Token"] {
            assert!(parameters.iter().any(|item| item["name"] == header));
        }
        assert_eq!(
            parameters.iter().any(|item| item["name"] == "If-Match"),
            needs_etag
        );
    }
}

#[test]
pub(crate) fn published_example_forks_require_session_csrf_origin_and_idempotency() {
    let document = serde_json::to_value(openapi::document()).unwrap();
    for path in [
        "/api/v1/published-examples/{public_id}/forks",
        "/api/v1/published-examples/{public_id}/versions/{version_number}/forks",
    ] {
        let operation = &document["paths"][path]["post"];
        assert_eq!(operation["security"], json!([{"projectSessionCookie": []}]));
        let parameters = operation["parameters"].as_array().unwrap();
        for header in ["Origin", "X-CSRF-Token", "Idempotency-Key"] {
            assert!(parameters.iter().any(|item| item["name"] == header));
        }
        for status in [
            "200", "201", "401", "403", "404", "409", "413", "415", "422", "503", "504",
        ] {
            assert!(operation["responses"].get(status).is_some());
        }
        let schema = operation["responses"]["201"]["content"]["application/json"]["schema"]["$ref"]
            .as_str()
            .unwrap();
        assert_eq!(schema, "#/components/schemas/PublishedExampleForkView");
    }
    let fork_schema = document["components"]["schemas"]["PublishedExampleForkView"].to_string();
    for forbidden in [
        "sourceExampleId",
        "sourceExampleVersionId",
        "sourceBundleId",
        "projectVersionId",
        "storageScopeId",
        "idempotencyKey",
    ] {
        assert!(!fork_schema.contains(forbidden));
    }
}

#[test]
pub(crate) fn team_api_declares_session_csrf_etag_and_no_store_contracts() {
    let document = serde_json::to_value(openapi::document()).unwrap();
    for path in [
        "/api/v1/organizations/{organization_id}/teams",
        "/api/v1/organizations/{organization_id}/teams/{team_id}",
        "/api/v1/organizations/{organization_id}/teams/{team_id}/members",
        "/api/v1/organizations/{organization_id}/teams/{team_id}/members/{user_id}",
        "/api/v1/organizations/{organization_id}/teams/{team_id}/project-roles",
        "/api/v1/organizations/{organization_id}/teams/{team_id}/project-roles/{project_id}",
    ] {
        for (method, operation) in document["paths"][path].as_object().unwrap() {
            assert_eq!(
                operation["security"],
                json!([{"projectSessionCookie": []}]),
                "{method} {path} must require a browser Session"
            );
            let parameters = operation["parameters"].as_array().unwrap();
            if method != "get" {
                for header in ["Origin", "X-CSRF-Token"] {
                    assert!(parameters.iter().any(|item| item["name"] == header));
                }
            }
            for status in ["401", "403", "404", "422", "503", "504"] {
                assert!(
                    operation["responses"].get(status).is_some(),
                    "{method} {path} must document runtime status {status}"
                );
            }
            if operation.get("requestBody").is_some() {
                for status in ["413", "415"] {
                    assert!(
                        operation["responses"].get(status).is_some(),
                        "{method} {path} JSON body must document {status}"
                    );
                }
            }
            if method != "get" {
                assert!(operation["responses"].get("409").is_some());
            }
            for response in operation["responses"].as_object().unwrap().values() {
                if let Some(schema) = response
                    .get("content")
                    .and_then(|content| content.get("application/problem+json"))
                {
                    assert_eq!(
                        schema["schema"]["$ref"],
                        "#/components/schemas/ProblemDetails"
                    );
                }
            }
        }
    }

    for (path, method) in [
        (
            "/api/v1/organizations/{organization_id}/teams/{team_id}",
            "patch",
        ),
        (
            "/api/v1/organizations/{organization_id}/teams/{team_id}/members/{user_id}",
            "patch",
        ),
        (
            "/api/v1/organizations/{organization_id}/teams/{team_id}/project-roles/{project_id}",
            "patch",
        ),
    ] {
        let operation = &document["paths"][path][method];
        assert!(
            operation["parameters"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["name"] == "If-Match")
        );
        assert!(operation["responses"].get("412").is_some());
        assert!(operation["responses"].get("428").is_some());
    }
}

#[tokio::test]
pub(crate) async fn problem_schema_tracks_the_actual_safe_error_shape() {
    let document = serde_json::to_value(openapi::document()).unwrap();
    let schema = &document["components"]["schemas"]["ProblemDetails"];
    assert_eq!(
        schema["required"],
        json!([
            "type",
            "title",
            "status",
            "detail",
            "instance",
            "code",
            "request_id",
            "errors"
        ])
    );

    let response = get(build_router(), "/missing/private?access_token=do-not-leak").await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let problem = json_body(response).await;
    assert_eq!(
        sorted_keys(&problem),
        vec![
            "code",
            "detail",
            "errors",
            "instance",
            "request_id",
            "status",
            "title",
            "type"
        ]
    );
    let serialized = problem.to_string();
    for secret in ["access_token", "do-not-leak", "/private/", "stack trace"] {
        assert!(
            !serialized.contains(secret),
            "problem response leaked {secret}"
        );
    }
}

#[test]
pub(crate) fn project_openapi_declares_every_error_as_problem_json() {
    let document = serde_json::to_value(openapi::document()).unwrap();
    let scheme = &document["components"]["securitySchemes"]["projectSessionCookie"];
    assert_eq!(scheme["type"], "apiKey");
    assert_eq!(scheme["in"], "cookie");
    assert_eq!(scheme["name"], "__Host-nuriteo_session");
    let bearer = &document["components"]["securitySchemes"]["accessTokenBearer"];
    assert_eq!(bearer["type"], "http");
    assert_eq!(bearer["scheme"], "bearer");
    for (path, item) in document["paths"].as_object().unwrap() {
        if !path.contains("/projects") {
            continue;
        }
        for (method, operation) in item.as_object().unwrap() {
            let bearer_enabled = (path
                == "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}"
                && method == "get")
                || (matches!(
                    path.as_str(),
                    "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/archive"
                        | "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/restore"
                ) && method == "post");
            assert_eq!(
                operation["security"],
                if bearer_enabled {
                    json!([{"projectSessionCookie": []}, {"accessTokenBearer": []}])
                } else {
                    json!([{"projectSessionCookie": []}])
                },
                "{method} {path} must declare its exact authentication alternatives"
            );
            if operation.get("requestBody").is_some() {
                for status in ["413", "415"] {
                    assert!(
                        operation["responses"].get(status).is_some(),
                        "{path} JSON-body operation must document {status}"
                    );
                }
            }
            let required_headers = operation["parameters"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|parameter| parameter["in"] == "header" && parameter["required"] == true)
                .map(|parameter| parameter["name"].as_str().unwrap())
                .collect::<Vec<_>>();
            if method == "get" || bearer_enabled {
                assert!(!required_headers.contains(&"Origin"));
                assert!(!required_headers.contains(&"X-CSRF-Token"));
            } else {
                assert!(
                    required_headers.contains(&"Origin"),
                    "{method} {path} must require Origin"
                );
                assert!(
                    required_headers.contains(&"X-CSRF-Token"),
                    "{method} {path} must require X-CSRF-Token"
                );
            }
            for (status, response) in operation["responses"].as_object().unwrap() {
                if status.starts_with('2') {
                    continue;
                }
                let content = response["content"].as_object().unwrap_or_else(|| {
                    panic!("{path} response {status} must declare Problem content")
                });
                assert_eq!(
                    content.keys().collect::<Vec<_>>(),
                    vec!["application/problem+json"],
                    "{path} response {status} must be RFC 9457"
                );
                assert_eq!(
                    content["application/problem+json"]["schema"]["$ref"],
                    "#/components/schemas/ProblemDetails"
                );
            }
        }
    }
}

#[test]
pub(crate) fn project_content_download_is_declared_as_binary_octets() {
    let document = serde_json::to_value(openapi::document()).unwrap();
    let response = &document["paths"]["/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/content/{bundle_id}"]
        ["get"]["responses"]["200"];
    assert_eq!(
        response["content"]["application/octet-stream"]["schema"],
        json!({"type": "string", "format": "binary"})
    );
    assert!(
        response["content"].get("text/plain").is_none(),
        "Project Bundle bytes must never be modeled as text"
    );
}

#[test]
pub(crate) fn project_environment_is_write_only_for_secrets_and_session_bound() {
    let document = serde_json::to_value(openapi::document()).unwrap();
    let base = "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}";
    for (path, method) in [
        ("/environment", "get"),
        ("/environment/variables", "post"),
        ("/environment/variables/{name}", "delete"),
        ("/environment/import", "post"),
        ("/runtime-environment", "get"),
    ] {
        let operation = &document["paths"][format!("{base}{path}")][method];
        assert_eq!(
            operation["security"],
            json!([{"projectSessionCookie": []}]),
            "{method} {path}"
        );
    }
    let schemas = &document["components"]["schemas"];
    // The settings list carries no field a secret's value could travel in
    // besides the plain-only `value`, and the runtime view is its own schema.
    let listed = schemas["EnvironmentVariableView"]["properties"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect::<Vec<_>>();
    assert_eq!(listed, ["kind", "name", "updatedAt", "value"]);
    assert_eq!(
        schemas["EnvironmentVariableKindView"]["enum"],
        json!(["plain", "secret"])
    );
    let runtime = &document["paths"][format!("{base}/runtime-environment")]["get"];
    assert_eq!(
        runtime["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/RuntimeEnvironmentView"
    );
    assert!(runtime["responses"].get("403").is_some());
}
