use serde::Serialize;
use utoipa::ToSchema;

use crate::identity::BrowserRequestHeaders;
use crate::project::ProjectId;

use super::super::GitTreeReference;
use super::super::branches::{ChangeBase, GitPullRequestRecord};
use super::super::changes::{FileChange, FileDiff, FileSide};
use super::remotes::{GitOperationView, GitRemoteView};
use super::{GitHttpError, GitHttpService, format_time, map_operation_error};

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchView {
    pub name: String,
    pub head_sha: String,
    pub current: bool,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchListView {
    pub remote: GitRemoteView,
    pub branches: Vec<GitBranchView>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GitPullRequestView {
    pub id: String,
    pub number: u64,
    pub web_url: String,
    pub title: String,
    pub source_branch: String,
    pub target_branch: String,
    /// `open`, `merged` or `closed`.
    pub state: &'static str,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectChangeBaseView {
    /// `git` (last synchronized commit), `version` (latest saved version) or
    /// `none`.
    pub kind: &'static str,
    pub branch: Option<String>,
    pub commit_sha: Option<String>,
    pub version_id: Option<String>,
    pub version_name: Option<String>,
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFileChangeView {
    pub path: String,
    /// `added`, `modified` or `deleted`.
    pub status: &'static str,
    pub base_bytes: Option<u64>,
    pub current_bytes: Option<u64>,
    pub binary: bool,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectChangesView {
    pub base: ProjectChangeBaseView,
    pub files: Vec<ProjectFileChangeView>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTreeComparisonView {
    pub files: Vec<ProjectFileChangeView>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFileSideView {
    /// `absent`, `text`, `binary` or `too_large`.
    pub kind: &'static str,
    pub text: Option<String>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFileDiffView {
    pub path: String,
    pub status: &'static str,
    pub base: ProjectFileSideView,
    pub current: ProjectFileSideView,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRevertView {
    pub project_version: i64,
}

fn change_view(change: FileChange) -> ProjectFileChangeView {
    ProjectFileChangeView {
        path: change.path,
        status: change.status.as_str(),
        base_bytes: change.base_bytes,
        current_bytes: change.current_bytes,
        binary: change.binary,
    }
}

fn side_view(side: FileSide) -> ProjectFileSideView {
    let (kind, text) = match side {
        FileSide::Absent => ("absent", None),
        FileSide::Text(text) => ("text", Some(text)),
        FileSide::Binary => ("binary", None),
        FileSide::TooLarge => ("too_large", None),
    };
    ProjectFileSideView { kind, text }
}

fn diff_view(diff: FileDiff) -> ProjectFileDiffView {
    ProjectFileDiffView {
        path: diff.path,
        status: diff.status.as_str(),
        base: side_view(diff.base),
        current: side_view(diff.current),
    }
}

fn base_view(base: ChangeBase) -> Result<ProjectChangeBaseView, GitHttpError> {
    Ok(match base {
        ChangeBase::Git(remote) => ProjectChangeBaseView {
            kind: "git",
            branch: Some(remote.branch),
            commit_sha: Some(remote.remote_head_sha),
            version_id: None,
            version_name: None,
            created_at: None,
        },
        ChangeBase::Version {
            id,
            name,
            created_at,
        } => ProjectChangeBaseView {
            kind: "version",
            branch: None,
            commit_sha: None,
            version_id: Some(id.to_string()),
            version_name: Some(name),
            created_at: Some(format_time(created_at)?),
        },
        ChangeBase::None => ProjectChangeBaseView {
            kind: "none",
            branch: None,
            commit_sha: None,
            version_id: None,
            version_name: None,
            created_at: None,
        },
    })
}

fn pull_request_view(record: GitPullRequestRecord) -> Result<GitPullRequestView, GitHttpError> {
    Ok(GitPullRequestView {
        id: record.id.to_string(),
        number: record.number,
        web_url: record.web_url,
        title: record.title,
        source_branch: record.source_branch,
        target_branch: record.target_branch,
        state: record.state.as_str(),
        created_at: format_time(record.created_at)?,
        updated_at: format_time(record.updated_at)?,
    })
}

impl GitHttpService {
    pub(crate) async fn list_branches(
        &self,
        request: BrowserRequestHeaders<'_>,
        project_id: ProjectId,
    ) -> Result<GitBranchListView, GitHttpError> {
        let runtime = self.runtime()?;
        let identity = runtime.authenticate(request).await?;
        let (remote, branches) = runtime
            .operations
            .list_branches(identity.user_id, project_id)
            .await
            .map_err(map_operation_error)?;
        Ok(GitBranchListView {
            branches: branches
                .into_iter()
                .map(|branch| GitBranchView {
                    current: branch.name == remote.branch,
                    name: branch.name,
                    head_sha: branch.head_sha,
                })
                .collect(),
            remote: GitRemoteView::try_from(&remote)?,
        })
    }

    pub(crate) async fn create_branch(
        &self,
        request: BrowserRequestHeaders<'_>,
        project_id: ProjectId,
        expected_head: &str,
        name: &str,
        checkout: bool,
        correlation_id: &str,
    ) -> Result<GitRemoteView, GitHttpError> {
        let runtime = self.runtime()?;
        let identity = runtime.authenticate(request).await?;
        let remote = runtime
            .operations
            .create_branch(
                identity.user_id,
                project_id,
                expected_head,
                name,
                checkout,
                correlation_id,
            )
            .await
            .map_err(map_operation_error)?;
        GitRemoteView::try_from(&remote)
    }

    pub(crate) async fn switch_branch(
        &self,
        request: BrowserRequestHeaders<'_>,
        project_id: ProjectId,
        expected_head: &str,
        branch: &str,
        discard_changes: bool,
        correlation_id: &str,
    ) -> Result<GitOperationView, GitHttpError> {
        let runtime = self.runtime()?;
        let identity = runtime.authenticate(request).await?;
        let (remote, outcome) = runtime
            .operations
            .switch_branch(
                identity.user_id,
                project_id,
                expected_head,
                branch,
                discard_changes,
                correlation_id,
            )
            .await
            .map_err(map_operation_error)?;
        GitOperationView::from_parts(&remote, &outcome)
    }

    pub(crate) async fn list_changes(
        &self,
        request: BrowserRequestHeaders<'_>,
        project_id: ProjectId,
    ) -> Result<ProjectChangesView, GitHttpError> {
        let runtime = self.runtime()?;
        let identity = runtime.authenticate(request).await?;
        let (base, files) = runtime
            .operations
            .list_changes(identity.user_id, project_id)
            .await
            .map_err(map_operation_error)?;
        Ok(ProjectChangesView {
            base: base_view(base)?,
            files: files.into_iter().map(change_view).collect(),
        })
    }

    pub(crate) async fn change_file(
        &self,
        request: BrowserRequestHeaders<'_>,
        project_id: ProjectId,
        path: &str,
    ) -> Result<ProjectFileDiffView, GitHttpError> {
        let runtime = self.runtime()?;
        let identity = runtime.authenticate(request).await?;
        runtime
            .operations
            .change_file(identity.user_id, project_id, path)
            .await
            .map(diff_view)
            .map_err(map_operation_error)
    }

    pub(crate) async fn revert_changes(
        &self,
        request: BrowserRequestHeaders<'_>,
        project_id: ProjectId,
        expected_head: &str,
        paths: &[String],
        correlation_id: &str,
    ) -> Result<ProjectRevertView, GitHttpError> {
        let runtime = self.runtime()?;
        let identity = runtime.authenticate(request).await?;
        runtime
            .operations
            .revert_changes(
                identity.user_id,
                project_id,
                expected_head,
                paths,
                correlation_id,
            )
            .await
            .map(|project_version| ProjectRevertView { project_version })
            .map_err(map_operation_error)
    }

    pub(crate) async fn list_pull_requests(
        &self,
        request: BrowserRequestHeaders<'_>,
        project_id: ProjectId,
    ) -> Result<Vec<GitPullRequestView>, GitHttpError> {
        let runtime = self.runtime()?;
        let identity = runtime.authenticate(request).await?;
        runtime
            .operations
            .list_pull_requests(identity.user_id, project_id)
            .await
            .map_err(map_operation_error)?
            .into_iter()
            .map(pull_request_view)
            .collect()
    }

    pub(crate) async fn create_pull_request(
        &self,
        request: BrowserRequestHeaders<'_>,
        project_id: ProjectId,
        title: &str,
        body: &str,
        target_branch: &str,
        correlation_id: &str,
    ) -> Result<GitPullRequestView, GitHttpError> {
        let runtime = self.runtime()?;
        let identity = runtime.authenticate(request).await?;
        let record = runtime
            .operations
            .create_pull_request(
                identity.user_id,
                project_id,
                title,
                body,
                target_branch,
                correlation_id,
            )
            .await
            .map_err(map_operation_error)?;
        pull_request_view(record)
    }

    pub(crate) async fn compare_trees(
        &self,
        request: BrowserRequestHeaders<'_>,
        project_id: ProjectId,
        from: GitTreeReference,
        to: GitTreeReference,
    ) -> Result<ProjectTreeComparisonView, GitHttpError> {
        let runtime = self.runtime()?;
        let identity = runtime.authenticate(request).await?;
        let (left, right) = runtime
            .operations
            .compare_saved_trees(identity.user_id, project_id, from, to)
            .await
            .map_err(map_operation_error)?;
        Ok(ProjectTreeComparisonView {
            files: super::super::changes::diff_trees(&left, &right)
                .into_iter()
                .map(change_view)
                .collect(),
        })
    }

    pub(crate) async fn compare_file(
        &self,
        request: BrowserRequestHeaders<'_>,
        project_id: ProjectId,
        from: GitTreeReference,
        to: GitTreeReference,
        path: &str,
    ) -> Result<ProjectFileDiffView, GitHttpError> {
        let runtime = self.runtime()?;
        let identity = runtime.authenticate(request).await?;
        let (left, right) = runtime
            .operations
            .compare_saved_trees(identity.user_id, project_id, from, to)
            .await
            .map_err(map_operation_error)?;
        super::super::changes::file_diff(&left, &right, path)
            .map(diff_view)
            .ok_or(GitHttpError::NotFound)
    }
}
