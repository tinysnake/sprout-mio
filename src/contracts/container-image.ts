/** Docker image references must be pinned to a digest, never a mutable tag. */
export const PINNED_CONTAINER_IMAGE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:[0-9a-f]{64}$/;
export const PINNED_CONTAINER_IMAGE_MESSAGE =
  "容器镜像必须固定到 sha256 digest（name@sha256:...），拒绝 tag-only 镜像";
