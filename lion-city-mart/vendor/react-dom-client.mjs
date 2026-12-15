// re-exports from the single React bundle (keeps one React instance)
import { C as M } from './react-bundle.mjs';
export default M;
export const createRoot = M.createRoot;
export const hydrateRoot = M.hydrateRoot;
