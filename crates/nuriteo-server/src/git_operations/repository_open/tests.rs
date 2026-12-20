use super::*;

fn refs() -> AdvertisedRefs {
    AdvertisedRefs::from_heads([
        ("HEAD", Some("refs/heads/main")),
        ("refs/heads/main", None),
        ("refs/heads/feature/login", None),
        ("refs/heads/feature", None),
        ("refs/tags/v1.0.0", None),
        ("refs/tags/v1.0.0^{}", None),
        ("refs/tags/main", None),
        ("refs/pull/1/head", None),
    ])
}

#[test]
fn advertised_refs_keep_branches_tags_and_the_head_branch() {
    let refs = refs();
    assert_eq!(refs.default_branch.as_deref(), Some("main"));
    assert_eq!(
        refs.branches.iter().map(String::as_str).collect::<Vec<_>>(),
        ["feature", "feature/login", "main"]
    );
    assert_eq!(
        refs.tags.iter().map(String::as_str).collect::<Vec<_>>(),
        ["main", "v1.0.0"]
    );
}

#[test]
fn no_tree_path_opens_the_default_branch() {
    assert_eq!(
        refs().resolve(None).unwrap(),
        ResolvedReference {
            kind: GitReferenceKind::Branch,
            name: "main".to_owned(),
            subpath: None,
        }
    );
    let empty = AdvertisedRefs::default();
    assert_eq!(empty.resolve(None), Err(GitExecutorError::NotFound));
}

#[test]
fn tree_paths_resolve_the_longest_ref_then_a_directory() {
    let refs = refs();
    let resolved = refs.resolve(Some("feature/login/src/app")).unwrap();
    assert_eq!(resolved.kind, GitReferenceKind::Branch);
    assert_eq!(resolved.name, "feature/login");
    assert_eq!(resolved.subpath.as_deref(), Some("src/app"));
    assert_eq!(resolved.remote_ref(), "refs/heads/feature/login");

    let shorter = refs.resolve(Some("feature/other")).unwrap();
    assert_eq!(shorter.name, "feature");
    assert_eq!(shorter.subpath.as_deref(), Some("other"));

    let tag = refs.resolve(Some("v1.0.0/docs")).unwrap();
    assert_eq!(tag.kind, GitReferenceKind::Tag);
    assert_eq!(tag.remote_ref(), "refs/tags/v1.0.0");
    assert_eq!(tag.subpath.as_deref(), Some("docs"));

    // A branch wins over a tag with the same name, as on GitHub.
    assert_eq!(
        refs.resolve(Some("main")).unwrap().kind,
        GitReferenceKind::Branch
    );
    assert_eq!(
        refs.resolve(Some("missing/src")),
        Err(GitExecutorError::NotFound)
    );
}

#[test]
fn locators_accept_hosted_repository_shapes_only() {
    let github = GitRepositoryLocator::new(
        GitRepositoryHost::GitHub,
        "vercel/next.js.git",
        Some("/canary/examples/blog-starter/"),
    )
    .unwrap();
    assert_eq!(github.repository(), "vercel/next.js");
    assert_eq!(github.repository_name(), "next.js");
    assert_eq!(github.tree_path(), Some("canary/examples/blog-starter"));
    assert_eq!(
        github.repository_url(&builtin_provider(GitRepositoryHost::GitHub)),
        "https://github.com/vercel/next.js.git"
    );

    let gitlab =
        GitRepositoryLocator::new(GitRepositoryHost::GitLab, "group/sub/project", None).unwrap();
    assert_eq!(gitlab.tree_path(), None);
    let mut self_managed = builtin_provider(GitRepositoryHost::GitLab);
    self_managed.canonical_host = "git.example.test".to_owned();
    self_managed.canonical_port = 8443;
    assert_eq!(
        gitlab.repository_url(&self_managed),
        "https://git.example.test:8443/group/sub/project.git"
    );

    for repository in [
        "owner",
        "owner/repo/extra",
        "owner/../repo",
        "own er/repo",
        "owner/.hidden",
        "owner/repo?x=1",
        "",
    ] {
        assert_eq!(
            GitRepositoryLocator::new(GitRepositoryHost::GitHub, repository, None),
            Err(GitOperationError::InvalidInput),
            "{repository}"
        );
    }
    for tree_path in [
        "main/../etc",
        "main//src",
        "main/./src",
        "main\\src",
        "main/\u{0}",
    ] {
        assert_eq!(
            GitRepositoryLocator::new(GitRepositoryHost::GitHub, "owner/repo", Some(tree_path)),
            Err(GitOperationError::InvalidInput),
            "{tree_path}"
        );
    }
    assert_eq!(
        GitRepositoryHost::parse("bitbucket"),
        Err(GitOperationError::InvalidInput)
    );
}

#[test]
fn only_whole_branches_of_registered_providers_are_linked() {
    let snapshot = |kind, subpath: Option<&str>, skipped| GitRepositorySnapshot {
        reference: ResolvedReference {
            kind,
            name: "main".to_owned(),
            subpath: subpath.map(str::to_owned),
        },
        head_sha: "a".repeat(40),
        tree: GitTreeSnapshot::new(Vec::new()).unwrap(),
        skipped_entries: skipped,
        transferred_bytes: 0,
    };
    let registered = OpenProvider {
        metadata: builtin_provider(GitRepositoryHost::GitHub),
        registered: true,
    };
    let builtin = OpenProvider {
        metadata: builtin_provider(GitRepositoryHost::GitHub),
        registered: false,
    };
    assert!(can_link(
        &registered,
        &snapshot(GitReferenceKind::Branch, None, 0)
    ));
    assert!(!can_link(
        &builtin,
        &snapshot(GitReferenceKind::Branch, None, 0)
    ));
    assert!(!can_link(
        &registered,
        &snapshot(GitReferenceKind::Tag, None, 0)
    ));
    assert!(!can_link(
        &registered,
        &snapshot(GitReferenceKind::Branch, Some("docs"), 0)
    ));
    assert!(!can_link(
        &registered,
        &snapshot(GitReferenceKind::Branch, None, 1)
    ));
}

#[test]
fn hidden_repositories_and_missing_credentials_read_as_not_found() {
    assert_eq!(
        map_open_executor_error(GitExecutorError::AuthenticationFailed),
        GitOperationError::NotFound
    );
    assert_eq!(
        map_open_executor_error(GitExecutorError::NotFound),
        GitOperationError::NotFound
    );
    assert_eq!(
        map_open_executor_error(GitExecutorError::RateLimited),
        GitOperationError::RateLimited
    );
    assert_eq!(
        map_open_executor_error(GitExecutorError::TransferLimitExceeded),
        GitOperationError::TransferLimitExceeded
    );
    assert!(matches!(
        optional_credential(Err(GitOperationError::CredentialUnavailable)),
        Ok(None)
    ));
    assert!(matches!(
        optional_credential(Err(GitOperationError::Unavailable)),
        Err(GitOperationError::Unavailable)
    ));
}

#[test]
fn next_projects_get_the_next_template() {
    let file = |path: &str| {
        crate::git_operations::embedded::GitTreeFile::new(
            path,
            false,
            bytes::Bytes::from_static(b"x"),
        )
        .unwrap()
    };
    let next = GitTreeSnapshot::new(vec![file("next.config.mjs"), file("package.json")]).unwrap();
    let vite = GitTreeSnapshot::new(vec![
        file("vite.config.ts"),
        file("apps/web/next.config.js"),
    ])
    .unwrap();
    assert_eq!(template_for(&next), ProjectTemplate::NextApp);
    assert_eq!(template_for(&vite), ProjectTemplate::ViteReact);
}
