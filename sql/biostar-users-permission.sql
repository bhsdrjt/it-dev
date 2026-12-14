-- Run as DBA with backend stopped, after backing up ITMonitor.
-- Grants biostar.users.view to every role that already has biostar.import.
USE ITMonitor;
GO
SET XACT_ABORT ON;
BEGIN TRY
 BEGIN TRANSACTION;
 IF NOT EXISTS (SELECT 1 FROM dbo.AuthPermissions WITH (UPDLOCK, HOLDLOCK) WHERE Name = N'biostar.users.view')
  INSERT dbo.AuthPermissions(Name) VALUES(N'biostar.users.view');
 DECLARE @permissionId int = (SELECT Id FROM dbo.AuthPermissions WHERE Name = N'biostar.users.view');

 INSERT dbo.AuthRolePermissions(RoleId, PermissionId)
 SELECT DISTINCT rp.RoleId, @permissionId
 FROM dbo.AuthRolePermissions rp
 JOIN dbo.AuthPermissions p ON p.Id = rp.PermissionId
 WHERE p.Name = N'biostar.import'
  AND NOT EXISTS (
   SELECT 1 FROM dbo.AuthRolePermissions existing WITH (UPDLOCK, HOLDLOCK)
   WHERE existing.RoleId = rp.RoleId AND existing.PermissionId = @permissionId
  );
 COMMIT;
END TRY
BEGIN CATCH
 IF @@TRANCOUNT > 0 ROLLBACK;
 THROW;
END CATCH;
GO
-- Verify grants; reruns preserve administrator changes.
SELECT r.Name AS RoleName, p.Name AS PermissionName
FROM dbo.AuthRolePermissions rp
JOIN dbo.AuthRoles r ON r.Id = rp.RoleId
JOIN dbo.AuthPermissions p ON p.Id = rp.PermissionId
WHERE p.Name = N'biostar.users.view'
ORDER BY r.Name;
